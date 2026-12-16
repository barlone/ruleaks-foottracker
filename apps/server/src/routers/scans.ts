import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { isUuid } from '@ft/shared';
import { ScanStoreError, type ScanMeta } from '../ports.ts';
import { SCANS_PATH } from '../scan-files.ts';
import { authedProcedure, scanProcedure, router } from '../trpc.ts';

// Сканы документов ([scanstore-api]): uuid приходят в записях утечек (ключ scans), картинки — по /scans/<jobId>/<uuid>;
// фотографии ([photostore-api], ключ photos) — по /scans/<jobId>/photo/<uuid>, метаданных у них нет.

/** Сколько запросов метаданных одновременно уходит в хранилище. */
const META_CONCURRENCY = 4;

export const scansRouter = router({
  /** Какие хранилища включены; null — ни одного, бокс с картинками не показывается. */
  config: authedProcedure.query(({ ctx: { deps } }) =>
    deps.scans || deps.photos ? { imagePath: SCANS_PATH, scans: !!deps.scans, photos: !!deps.photos } : null),

  /** Тип документа, номер и владелец каждого скана; null — скана нет в хранилище. */
  meta: scanProcedure
    .input(z.object({ jobId: z.uuid(), ids: z.array(z.uuid()).min(1).max(100) }))
    .query(async ({ ctx, input }) => {
      const store = ctx.deps.scans;
      if (!store) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
      const ids = [...new Set(input.ids.map((s) => s.toLowerCase()).filter(isUuid))];
      if (!(await ctx.deps.searches.permitsScans(input.jobId, ctx.user.id, ids))) throw new TRPCError({ code: 'NOT_FOUND' });
      ctx.res.header('Cache-Control', 'private, no-store');
      const out: Record<string, ScanMeta | null> = {};
      let next = 0;
      try {
        await Promise.all(
          Array.from({ length: Math.min(META_CONCURRENCY, ids.length) }, async () => {
            while (next < ids.length) {
              const id = ids[next++]!;
              out[id] = await store.meta(id);
            }
          }),
        );
      } catch (e) {
        if (e instanceof ScanStoreError) throw new TRPCError({ code: 'BAD_GATEWAY', message: 'SCANSTORE_UNAVAILABLE', cause: e });
        throw e;
      }
      return out;
    }),
});
