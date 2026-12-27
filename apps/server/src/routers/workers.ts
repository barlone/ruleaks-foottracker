import { randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { appConfig } from '../config.ts';
import type { WorkerRecord } from '../ports.ts';
import { EntriesExhausted } from '../adapters/worker-pairings.ts';
import { WORKER_ONLINE_MS } from '../tasks/remote.ts';
import { activeProcedure, authedProcedure, isAdmin, router } from '../trpc.ts';
import { encodeInvite, entryCandidates, peersChanged, WORKER_MTU, wgKeyPair } from '../workers-wg.ts';
import { workerBuilds } from '../worker-downloads.ts';
import { WorkerFilesError, fileSources, fileWorker, listFolder, listWorkerStore } from '../worker-files.ts';
import { WORKER_PATH_MAX, type WorkerFileSource, type WorkerFolderView, type WorkerStoreView } from '@ft/shared';

// Раздел «Воркеры» в окне пользователя: привязка службы dsStalkerWorker к аккаунту, список и отзыв привязок.
// Сам воркер сюда не ходит — его маршруты в worker-api.ts (/worker/v1).
//   • личный воркер исполняет задания только своего владельца;
//   • общий — задания любого пользователя, поэтому привязывает и отзывает его только администратор
//     (users.admin; в соло-режимах — единственный пользователь): через общий воркер проходят токены шлюза всех.

const notFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });

/** Имя сайта в приглашении — его показывает воркер, прежде чем привязаться. */
const siteName = () => {
  const url = appConfig.telegram.siteUrl;
  return url && URL.canParse(url) ? new URL(url).host : 'd.s. Stalker';
};

function view(w: WorkerRecord) {
  return {
    id: w.id,
    name: w.name,
    shared: w.ownerId === null,
    online: w.lastSeenAt !== null && Date.now() - new Date(w.lastSeenAt).getTime() < WORKER_ONLINE_MS,
    capabilities: w.capabilities,
    slots: w.slots,
    version: w.version,
    platform: w.platform,
    createdAt: w.createdAt,
    lastSeenAt: w.lastSeenAt,
  };
}

export const workersRouter = router({
  /** null — воркеры выключены ([config] workers): раздела в окне пользователя нет. */
  config: authedProcedure.query(async ({ ctx }) => {
    if (!appConfig.workers.enabled) return null;
    // builds — готовые сборки воркера, которые можно скачать ([workers] downloads-dir); пусто — блока скачивания нет.
    return { canShare: await isAdmin(ctx.deps, ctx.user.id), transport: appConfig.workers.transport, builds: await workerBuilds() };
  }),

  /**
   * Свои воркеры с папкой файлов ([storage] dir воркера, worker-files.ts) — источники «из папки воркера». Общие не
   * входят: их папка — чужой компьютер.
   */
  fileSources: authedProcedure.query(async ({ ctx }): Promise<WorkerFileSource[]> => {
    if (!appConfig.workers.enabled) return [];
    return fileSources(ctx.deps, ctx.user.id);
  }),

  /** Подпапка сайта dsStalker у своего воркера: занято, предел, свободно на диске (для «Куда сохранить»). */
  store: authedProcedure
    .input(z.object({ workerId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }): Promise<WorkerStoreView> => {
      if (!appConfig.workers.enabled) throw notFound();
      try {
        const s = await listWorkerStore(await fileWorker(ctx.deps, ctx.user.id, input.workerId));
        return { used: s.used, limit: s.limit, free: s.free };
      } catch (e) {
        if (!(e instanceof WorkerFilesError)) throw e;
        throw new TRPCError({ code: e.code === 'WORKER_NOT_FOUND' ? 'NOT_FOUND' : 'CONFLICT', message: e.code });
      }
    }),

  /**
   * Содержимое папки своего воркера (только владельцу). path — от корня папки через «/», '' — корень.
   * Чтение, но mutation: имена папок («Клиенты/Иванов…») идут в теле запроса, а не в адресе, который пишут журналы nginx.
   */
  files: authedProcedure
    .input(z.object({ workerId: z.string().min(1).max(64), path: z.string().max(WORKER_PATH_MAX) }))
    .mutation(async ({ ctx, input }): Promise<WorkerFolderView> => {
      if (!appConfig.workers.enabled) throw notFound();
      try {
        return await listFolder(await fileWorker(ctx.deps, ctx.user.id, input.workerId), input.path);
      } catch (e) {
        if (!(e instanceof WorkerFilesError)) throw e;
        const code = e.code === 'WORKER_PATH_BAD' ? 'BAD_REQUEST' : e.code === 'WORKER_OFFLINE' || e.code === 'WORKER_NO_DIR' ? 'PRECONDITION_FAILED'
          : e.code === 'WORKER_FILES_FAILED' || e.code === 'WORKER_FILES_BUSY' ? 'BAD_GATEWAY' : 'NOT_FOUND';
        throw new TRPCError({ code, message: e.code });
      }
    }),

  /** Свои воркеры; администратору — ещё и общие. */
  list: authedProcedure.query(async ({ ctx }) => {
    if (!appConfig.workers.enabled) return [];
    const all = await ctx.deps.workers.list(ctx.user.id, await isAdmin(ctx.deps, ctx.user.id));
    return all.map(view);
  }),

  /**
   * Одноразовая привязка (10 минут). Нужен действующий доступ: воркер ходит к шлюзу с токеном владельца задания.
   *   transport = https     — код: его вводят в службе — `dsstalker_worker pair --code`;
   *   transport = wireguard — приглашение `dsw1.…` (workers-wg.ts): адреса ретрансляторов, ключ wgw и закрытый ключ
   *                           входа. Его вставляют в службу или открывают ссылкой dsstalker-worker://pair?invite=…
   */
  pair: activeProcedure.input(z.object({ shared: z.boolean() })).mutation(async ({ ctx, input }) => {
    if (!appConfig.workers.enabled) throw notFound();
    if (input.shared && !(await isAdmin(ctx.deps, ctx.user.id))) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
    const p = { ownerId: input.shared ? null : ctx.user.id, createdBy: ctx.user.id };
    const wg = appConfig.workers.wg;
    if (!wg) return { kind: 'code' as const, ...await ctx.deps.pairings.create(p) };
    const entry = wgKeyPair();
    const code = randomBytes(24).toString('base64url');
    let made: { ip: string; expiresAt: string };
    try {
      made = await ctx.deps.pairings.createEntry(p, { key: entry.publicKey, code, candidates: entryCandidates(wg) });
    } catch (e) {
      if (e instanceof EntriesExhausted) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'TOO_MANY_INVITES' });
      throw e;
    }
    // Пир ключа входа должен быть в wgw раньше, чем воркер постучится.
    await peersChanged();
    const invite = encodeInvite({
      v: 2, n: siteName(), r: wg.relays, k: wg.publicKey, a: `${wg.siteAddress}:${wg.apiPort}`,
      e: entry.privateKey, i: made.ip, x: Math.floor(Date.parse(made.expiresAt) / 1000), s: input.shared, m: WORKER_MTU, c: code,
    });
    return { kind: 'invite' as const, invite, expiresAt: made.expiresAt };
  }),

  /** Отзыв привязки: воркеру с этого момента отвечают 401, его задания подхватит сайт или другой воркер. */
  revoke: authedProcedure.input(z.object({ id: z.string().max(64) })).mutation(async ({ ctx, input }) => {
    if (!appConfig.workers.enabled) throw notFound();
    const w = await ctx.deps.workers.get(input.id);
    const mine = w && (w.ownerId === ctx.user.id || (w.ownerId === null && (await isAdmin(ctx.deps, ctx.user.id))));
    if (!w || !mine || !(await ctx.deps.workers.revoke(w.id))) throw notFound();
    console.log(`воркер «${w.name}» (${w.id}): привязка отозвана пользователем ${ctx.user.id}`);
    return { ok: true };
  }),
});
