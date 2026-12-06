import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { ListSearchRequest } from '@ft/shared';
import { ListSearchRefused, cancelListSearch, currentListSearch, dismissListSearch, startListSearch } from '../search/listSearch.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';

// «Поиск списком» — вкладка поиска по атрибутам: пакетный поиск по строкам списка с записью найденного в другой
// список. Задание идёт на сервере и живёт в памяти (search/listSearch.ts); страница опрашивает current.

const JobId = z.string().min(1).max(64);

export const listSearchRouter = router({
  start: activeProcedure.input(ListSearchRequest).mutation(async ({ ctx, input }) => {
    try {
      return await startListSearch(ctx.deps, ctx.user, input);
    } catch (e) {
      if (e instanceof ListSearchRefused) {
        const busy = e.message === 'LIST_SEARCH_BUSY' || e.message === 'LIST_SEARCH_LIMIT';
        throw new TRPCError({ code: busy ? 'TOO_MANY_REQUESTS' : e.message === 'NO_API_TOKEN' ? 'FORBIDDEN' : 'BAD_REQUEST', message: e.message, cause: e });
      }
      throw e;
    }
  }),

  /** Последнее задание пользователя: идущее или завершённое (итог); null — нет. */
  current: authedProcedure.query(({ ctx }) => currentListSearch(ctx.user.id)),

  cancel: authedProcedure.input(z.object({ id: JobId })).mutation(({ ctx, input }) => cancelListSearch(ctx.user.id, input.id)),

  dismiss: authedProcedure.input(z.object({ id: JobId })).mutation(({ ctx, input }) => dismissListSearch(ctx.user.id, input.id)),
});
