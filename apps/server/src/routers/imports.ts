import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { ImportError } from '../export/read.ts';
import { appendChunk, commitUpload, inspectUpload } from '../export/uploads.ts';
import { activeProcedure, importsInFlight, router } from '../trpc.ts';

// Импорт файла экспорта: upload (частями) → inspect (пароль, что внутри, что будет перезаписано) → commit.
// В демо пакеты живут в памяти, с PostgreSQL между запросами храним исходный файл.

/** Ошибки разбора файла — BAD_REQUEST с кодом (BAD_FILE: подробность — после двоеточия). */
const importProcedure = activeProcedure.use(async ({ next }) => {
  const r = await next();
  const cause = r.ok ? null : r.error.cause;
  if (cause instanceof ImportError) {
    const detail = typeof cause.cause === 'string' && cause.code === 'BAD_FILE' ? `: ${cause.cause}` : '';
    throw new TRPCError({ code: 'BAD_REQUEST', message: `${cause.code}${detail}`, cause });
  }
  return r;
});

const importWork = importProcedure.use(({ ctx, next }) => importsInFlight.run(ctx.user.id, () => next()));

const UploadId = z.string().min(1).max(64);

export const importsRouter = router({
  /** Часть файла в base64; первая — без uploadId. Части меньше bodyLimit сервера. */
  upload: importProcedure
    .input(z.object({ uploadId: UploadId.optional(), chunk: z.string().min(1).max(8_000_000) }))
    .mutation(async ({ ctx, input }) => {
      const chunk = Buffer.from(input.chunk, 'base64');
      const uploadId = ctx.deps.uploads
        ? await ctx.deps.uploads.append(ctx.user.id, input.uploadId, chunk)
        : appendChunk(ctx.user.id, input.uploadId, chunk);
      return { uploadId };
    }),

  /** Расшифровать и проверить; можно повторять с другим паролем. */
  inspect: importWork
    .input(z.object({ uploadId: UploadId, password: z.string().max(256) }))
    .mutation(({ ctx, input }) => ctx.deps.uploads
      ? ctx.deps.uploads.inspect(ctx.deps, ctx.user.id, input.uploadId, input.password)
      : inspectUpload(ctx.deps, ctx.user.id, input.uploadId, input.password)),

  commit: importWork.input(z.object({ uploadId: UploadId, password: z.string().max(256).default('') })).mutation(({ ctx, input }) =>
    ctx.deps.uploads ? ctx.deps.uploads.commit(ctx.deps, ctx.user.id, input.uploadId, input.password)
      : commitUpload(ctx.deps, ctx.user.id, input.uploadId)),
});
