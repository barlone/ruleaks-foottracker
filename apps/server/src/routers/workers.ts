import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { workerPairings } from '../adapters/worker-pairings.ts';
import { appConfig } from '../config.ts';
import type { Deps, WorkerRecord } from '../ports.ts';
import { WORKER_ONLINE_MS } from '../tasks/remote.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';

// Раздел «Воркеры» в окне пользователя: привязка службы dsStalkerWorker к аккаунту, список и отзыв привязок.
// Сам воркер сюда не ходит — его маршруты в worker-api.ts (/worker/v1).
//   • личный воркер исполняет задания только своего владельца;
//   • общий — задания любого пользователя, поэтому привязывает и отзывает его только администратор
//     (users.botadmin; в соло-режимах — единственный пользователь): через общий воркер проходят токены шлюза всех.

const notFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });

/** Может ли пользователь распоряжаться общими воркерами. */
async function isAdmin(deps: Deps, userId: string): Promise<boolean> {
  return deps.soloUserId === userId || (await deps.users.isBotAdmin(userId));
}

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
    return { canShare: await isAdmin(ctx.deps, ctx.user.id) };
  }),

  /** Свои воркеры; администратору — ещё и общие. */
  list: authedProcedure.query(async ({ ctx }) => {
    if (!appConfig.workers.enabled) return [];
    const all = await ctx.deps.workers.list(ctx.user.id, await isAdmin(ctx.deps, ctx.user.id));
    return all.map(view);
  }),

  /**
   * Одноразовый код привязки (10 минут): его вводят в службе — `dsstalker_worker pair`. Нужен действующий доступ:
   * воркер ходит к шлюзу с токеном владельца задания.
   */
  pair: activeProcedure.input(z.object({ shared: z.boolean() })).mutation(async ({ ctx, input }) => {
    if (!appConfig.workers.enabled) throw notFound();
    if (input.shared && !(await isAdmin(ctx.deps, ctx.user.id))) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
    return workerPairings.create({ ownerId: input.shared ? null : ctx.user.id, createdBy: ctx.user.id });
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
