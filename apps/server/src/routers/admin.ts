import { flushActivity } from '../activity.ts';
import { adminProcedure, authedProcedure, isAdmin, router } from '../trpc.ts';

// Раздел администратора («Система»): системные настройки и возможности. Доступен users.admin (в соло-режимах —
// единственному пользователю); остальным процедуры отвечают NOT_FOUND, а config — null (ссылки на раздел нет).

export const adminRouter = router({
  /** null — не администратор. activity — ведётся ли таблица активности (нужна [project-db]). */
  config: authedProcedure.query(async ({ ctx }) => {
    if (!(await isAdmin(ctx.deps, ctx.user.id))) return null;
    return { activity: ctx.deps.activity !== null };
  }),

  /** Последняя активность пользователей (user_activity), недавние первыми. Только имена процедур, без входа запросов. */
  activity: adminProcedure.query(async ({ ctx }) => {
    if (!ctx.deps.activity) return [];
    await flushActivity();
    return ctx.deps.activity.list();
  }),
});
