import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { userCounts } from '../funstat/counts.ts';
import { FunstatError } from '../funstat/pool.ts';
import { activeProcedure, router } from '../trpc.ts';

// Данные API FunStat для страниц поиска: запросы идут токенами из пула (их ведёт администратор).

const counts = userCounts();

export const funstatRouter = router({
  /** Сообщений и групп пользователя в FunStat; null — нет годных токенов, показывать нечего. */
  userCounts: activeProcedure.input(z.object({ tgid: z.string().regex(/^\d{1,19}$/) })).query(async ({ ctx, input }) => {
    try {
      return await counts(ctx.deps.funstat, input.tgid);
    } catch (e) {
      if (!(e instanceof FunstatError)) throw e;
      // Искомый ID в журнал не пишется.
      if (e.code === 'API') console.warn(`funstat: счётчики пользователя — отказ: ${e.status} ${e.detail}`);
      // 403 после всех повторов: так FunStat отвечает и о пользователе, закрывшем свои данные.
      throw new TRPCError({ code: 'BAD_GATEWAY', message: e.code === 'API' && e.status === 403 ? 'FUNSTAT_HIDDEN' : `FUNSTAT_${e.code}` });
    }
  }),
});
