import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { maskVkToken, newId, parseVkToken, VK_NOTE_MAX, type VkTokenView } from '@ft/shared';
import { flushActivity } from '../activity.ts';
import { appConfig } from '../config.ts';
import type { Deps, VkTokenRecord } from '../ports.ts';
import { checkVkToken } from '../vk/check.ts';
import { adminProcedure, authedProcedure, isAdmin, router } from '../trpc.ts';

// Раздел администратора: «Система» (возможности) и «Настройки». Доступен users.admin (в соло-режимах —
// единственному пользователю); остальным процедуры отвечают NOT_FOUND, а config — null (ссылки на раздел нет).

const notFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });

/** Значение токена в браузер не уходит — только начало и конец. */
function view(t: VkTokenRecord): VkTokenView {
  const { token, ...rest } = t;
  return { ...rest, tokenMask: maskVkToken(token) };
}

/** Поле токена: сам токен или адрес с access_token=…; не похоже на токен — BAD_VK_TOKEN. */
const TokenInput = z.string().max(2000).transform((s, ctx) => {
  const token = parseVkToken(s);
  if (token) return token;
  ctx.addIssue({ code: 'custom', message: 'BAD_VK_TOKEN' });
  return z.NEVER;
});
const Note = z.string().trim().max(VK_NOTE_MAX);
const TokenId = z.object({ id: z.string().max(64) });

/** Проверить токен в VK и записать итог. Значение токена и ответ VK в журнал не пишутся — только итог. */
async function check(deps: Deps, t: VkTokenRecord): Promise<VkTokenRecord> {
  const result = await checkVkToken(t.token, appConfig.vk);
  console.log(`vk-токен ${t.id}: проверка → ${result.state}${result.code !== null ? ` (код ${result.code})` : result.error ? ` (${result.error})` : ''}`);
  // null — пока шла проверка, токен удалили или заменили: показываем то, что было.
  return (await deps.vkTokens.setCheck(t.id, t.token, result)) ?? t;
}

/** Нативные токены API VK: «Настройки» → первая вкладка. */
const vkTokensRouter = router({
  list: adminProcedure.query(async ({ ctx }) => (await ctx.deps.vkTokens.list()).map(view)),

  /** Новый токен сразу проверяется; недействительный всё равно сохраняется — итог виден в таблице. */
  create: adminProcedure
    .input(z.object({ token: TokenInput, note: Note.default(''), enabled: z.boolean().default(true) }))
    .mutation(async ({ ctx, input }) => {
      const t = await ctx.deps.vkTokens.create({ id: newId(), ...input }, ctx.user.id);
      console.log(`vk-токен ${t.id}: добавлен пользователем ${ctx.user.id}`);
      return view(await check(ctx.deps, t));
    }),

  /** token не задан — значение остаётся прежним; заданный новый проверяется сразу. */
  update: adminProcedure
    .input(TokenId.extend({ token: TokenInput.optional(), note: Note.optional(), enabled: z.boolean().optional() }))
    .mutation(async ({ ctx, input }) => {
      const { id, ...patch } = input;
      const before = await ctx.deps.vkTokens.get(id);
      const t = before && (await ctx.deps.vkTokens.update(id, patch));
      if (!before || !t) throw notFound();
      const replaced = t.token !== before.token;
      if (replaced) console.log(`vk-токен ${t.id}: значение заменено пользователем ${ctx.user.id}`);
      return view(replaced ? await check(ctx.deps, t) : t);
    }),

  remove: adminProcedure.input(TokenId).mutation(async ({ ctx, input }) => {
    if (!(await ctx.deps.vkTokens.remove(input.id))) throw notFound();
    console.log(`vk-токен ${input.id}: удалён пользователем ${ctx.user.id}`);
    return { ok: true };
  }),

  /** Проверка по кнопке: запрос users.get к API VK с этим токеном. */
  check: adminProcedure.input(TokenId).mutation(async ({ ctx, input }) => {
    const t = await ctx.deps.vkTokens.get(input.id);
    if (!t) throw notFound();
    return view(await check(ctx.deps, t));
  }),
});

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

  vkTokens: vkTokensRouter,
});
