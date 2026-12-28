import { ListFillRequest } from '@ft/shared';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { ListFillRefused, cancelListFill, currentListFill, dismissListFill, startListFill } from '../search/listFill.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';

// Заливка списка по особому условию (search/listFill.ts); страница опрашивает current.

const ById = z.object({ id: z.string().min(1).max(64) });
const CODES: Record<string, TRPCError['code']> = { NOT_FOUND: 'NOT_FOUND', NO_RIGHTS: 'FORBIDDEN', NO_API_TOKEN: 'FORBIDDEN', LIST_FILL_BUSY: 'TOO_MANY_REQUESTS' };

export const listFillRouter = router({
  start: activeProcedure.input(ListFillRequest).mutation(async ({ ctx, input }) => {
    try {
      return await startListFill(ctx.deps, ctx.user, input);
    } catch (e) {
      if (e instanceof ListFillRefused) throw new TRPCError({ code: CODES[e.message] ?? 'BAD_REQUEST', message: e.message, cause: e });
      throw e;
    }
  }),
  current: authedProcedure.query(({ ctx }) => currentListFill(ctx.deps, ctx.user.id)),
  cancel: authedProcedure.input(ById).mutation(({ ctx, input }) => cancelListFill(ctx.deps, ctx.user.id, input.id)),
  dismiss: authedProcedure.input(ById).mutation(({ ctx, input }) => dismissListFill(ctx.deps, ctx.user.id, input.id)),
});
