import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { PindexRefused, cancelPindex, currentPindex, startPindex } from '../search/pindex.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';

// Расчёт PIndex по Telegram ID из ячейки списка (search/pindex.ts); страница опрашивает current.

const Id = z.string().min(1).max(64);
const CODES: Record<string, TRPCError['code']> = { NOT_FOUND: 'NOT_FOUND', NO_RIGHTS: 'FORBIDDEN', NO_API_TOKEN: 'FORBIDDEN', PINDEX_BUSY: 'TOO_MANY_REQUESTS' };

export const pindexRouter = router({
  start: activeProcedure
    .input(z.object({ listId: Id, rowId: Id, tgColumnId: Id, columnId: Id }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await startPindex(ctx.deps, ctx.user, input);
      } catch (e) {
        if (e instanceof PindexRefused) throw new TRPCError({ code: CODES[e.message] ?? 'BAD_REQUEST', message: e.message, cause: e });
        throw e;
      }
    }),

  current: authedProcedure.query(({ ctx }) => currentPindex(ctx.deps, ctx.user.id)),

  cancel: authedProcedure.input(z.object({ id: Id })).mutation(({ ctx, input }) => cancelPindex(ctx.deps, ctx.user.id, input.id)),
});
