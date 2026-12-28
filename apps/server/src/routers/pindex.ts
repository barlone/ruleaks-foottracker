import { TRPCError } from '@trpc/server';
import { PindexListRequest } from '@ft/shared';
import { z } from 'zod';
import { PindexRefused, cancelPindex, currentPindex, startPindex } from '../search/pindex.ts';
import { cancelPindexList, currentPindexList, dismissPindexList, startPindexList } from '../search/pindexList.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';

// Расчёт PIndex по Telegram ID из ячейки списка (search/pindex.ts); страница опрашивает current.

const Id = z.string().min(1).max(64);
const CODES: Record<string, TRPCError['code']> = { NOT_FOUND: 'NOT_FOUND', NO_RIGHTS: 'FORBIDDEN', NO_API_TOKEN: 'FORBIDDEN', PINDEX_BUSY: 'TOO_MANY_REQUESTS' };

async function start<T>(run: Promise<T>): Promise<T> {
  try {
    return await run;
  } catch (e) {
    if (e instanceof PindexRefused) throw new TRPCError({ code: CODES[e.message] ?? 'BAD_REQUEST', message: e.message, cause: e });
    throw e;
  }
}

export const pindexRouter = router({
  start: activeProcedure
    .input(z.object({ listId: Id, rowId: Id, tgColumnId: Id, columnId: Id }))
    .mutation(({ ctx, input }) => start(startPindex(ctx.deps, ctx.user, input))),

  current: authedProcedure.query(({ ctx }) => currentPindex(ctx.deps, ctx.user.id)),

  cancel: authedProcedure.input(z.object({ id: Id })).mutation(({ ctx, input }) => cancelPindex(ctx.deps, ctx.user.id, input.id)),

  // Операция «Расчёт PIndex» над всем списком (search/pindexList.ts).
  startList: activeProcedure.input(PindexListRequest).mutation(({ ctx, input }) => start(startPindexList(ctx.deps, ctx.user, input))),
  currentList: authedProcedure.query(({ ctx }) => currentPindexList(ctx.deps, ctx.user.id)),
  cancelList: authedProcedure.input(z.object({ id: Id })).mutation(({ ctx, input }) => cancelPindexList(ctx.deps, ctx.user.id, input.id)),
  dismissList: authedProcedure.input(z.object({ id: Id })).mutation(({ ctx, input }) => dismissPindexList(ctx.deps, ctx.user.id, input.id)),
});
