import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  ADMIN_MESSAGE_MAX, ADMIN_MESSAGE_USERS_MAX, ARCHIVE_STORE_MAX_BYTES, FUNSTAT_NOTE_MAX, FUNSTAT_RATE_DEFAULT,
  funstatClaims, FunstatRate, isUuid, maskFunstatToken, maskVkToken, newId, parseFunstatToken, parseVkToken, storePromisedBytes,
  storeQuotaFits, VK_NOTE_MAX, type ArchiveStoreAdminView, type ArchiveStoreUserRow, type FunstatTokenView, type VkTokenView,
} from '@ft/shared';
import { storeDisk, storeEnabled } from '../archive/store.ts';
import { flushActivity } from '../activity.ts';
import { forgetDiag } from '../diag.ts';
import { appConfig } from '../config.ts';
import type { Deps, FunstatTokenRecord, VkTokenRecord } from '../ports.ts';
import { checkVkToken } from '../vk/check.ts';
import { VkError } from '../vk/pool.ts';
import { adminProcedure, authedProcedure, isAdmin, router } from '../trpc.ts';

// Раздел администратора: «Система» (возможности) и «Настройки». Доступен users.admin (в соло-режимах —
// единственному пользователю); остальным процедуры отвечают NOT_FOUND, а config — null (ссылки на раздел нет).

const notFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });

/** Значение токена в браузер не уходит — только начало и конец. */
function view(deps: Deps, t: VkTokenRecord): VkTokenView {
  const { token, ...rest } = t;
  return { ...rest, tokenMask: maskVkToken(token), usage: deps.vk.usage(t.id) };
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
  // Проверка — тоже запрос этим токеном: занимает его слот частоты, как запросы пула.
  await deps.vk.slot(t.id);
  const result = await checkVkToken(t.token, appConfig.vk);
  console.log(`vk-токен ${t.id}: проверка → ${result.state}${result.code !== null ? ` (код ${result.code})` : result.error ? ` (${result.error})` : ''}`);
  // null — пока шла проверка, токен удалили или заменили: показываем то, что было.
  const saved = await deps.vkTokens.setCheck(t.id, t.token, result);
  // Пул узнаёт итог сразу: проверенный токен возвращается в работу, отказавший — выходит из неё.
  deps.vk.invalidate();
  return saved ?? t;
}

/** Нативные токены API VK: «Настройки» → первая вкладка. */
const vkTokensRouter = router({
  list: adminProcedure.query(async ({ ctx }) => (await ctx.deps.vkTokens.list()).map((t) => view(ctx.deps, t))),

  /** Новый токен сразу проверяется; недействительный всё равно сохраняется — итог виден в таблице. */
  create: adminProcedure
    .input(z.object({ token: TokenInput, note: Note.default(''), enabled: z.boolean().default(true) }))
    .mutation(async ({ ctx, input }) => {
      const t = await ctx.deps.vkTokens.create({ id: newId(), ...input }, ctx.user.id);
      console.log(`vk-токен ${t.id}: добавлен пользователем ${ctx.user.id}`);
      return view(ctx.deps, await check(ctx.deps, t));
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
      if (replaced) {
        console.log(`vk-токен ${t.id}: значение заменено пользователем ${ctx.user.id}`);
        ctx.deps.vk.forget(t.id);
      } else ctx.deps.vk.invalidate();
      return view(ctx.deps, replaced ? await check(ctx.deps, t) : t);
    }),

  remove: adminProcedure.input(TokenId).mutation(async ({ ctx, input }) => {
    if (!(await ctx.deps.vkTokens.remove(input.id))) throw notFound();
    ctx.deps.vk.forget(input.id);
    console.log(`vk-токен ${input.id}: удалён пользователем ${ctx.user.id}`);
    return { ok: true };
  }),

  /** Проверка по кнопке: запрос users.get к API VK с этим токеном. */
  check: adminProcedure.input(TokenId).mutation(async ({ ctx, input }) => {
    const t = await ctx.deps.vkTokens.get(input.id);
    if (!t) throw notFound();
    return view(ctx.deps, await check(ctx.deps, t));
  }),

  /**
   * Пробный запрос через пул (users.get по id 1): каким токеном он ушёл и за сколько. Показывает, что ротация
   * работает, не дожидаясь первого настоящего запроса.
   */
  probe: adminProcedure.mutation(async ({ ctx }) => {
    const started = Date.now();
    try {
      const { tokenId } = await ctx.deps.vk.call('users.get', { user_ids: '1' });
      const t = await ctx.deps.vkTokens.get(tokenId);
      return { tokenId, tokenMask: t ? maskVkToken(t.token) : '…', ms: Date.now() - started };
    } catch (e) {
      if (e instanceof VkError) throw new TRPCError({ code: 'BAD_GATEWAY', message: e.message });
      throw e;
    }
  }),
});

function funstatView(deps: Deps, t: FunstatTokenRecord): FunstatTokenView {
  const { token, ...rest } = t;
  return { ...rest, tokenMask: maskFunstatToken(token), uid: funstatClaims(token).uid, usage: deps.funstat.usage(t.id) };
}

const FunstatInput = z.string().max(4000).transform((s, ctx) => {
  const token = parseFunstatToken(s);
  if (token) return token;
  ctx.addIssue({ code: 'custom', message: 'BAD_FUNSTAT_TOKEN' });
  return z.NEVER;
});

/** Проверить токен в FunStat и записать итог. Значение токена и ответ в журнал не пишутся — только итог. */
async function funstatCheck(deps: Deps, t: FunstatTokenRecord): Promise<FunstatTokenRecord> {
  const result = await deps.funstat.check(t);
  console.log(`funstat-токен ${t.id}: проверка → ${result.state}${result.code !== null ? ` (${result.code})` : result.error ? ` (${result.error})` : ''}`);
  // null — пока шла проверка, токен удалили или заменили: показываем то, что было.
  const saved = await deps.funstatTokens.setCheck(t.id, t.token, result);
  deps.funstat.invalidate();
  return saved ?? t;
}

/** JWT токены API FunStat: «Настройки» → «JWT токены FunStat». */
const funstatTokensRouter = router({
  list: adminProcedure.query(async ({ ctx }) => (await ctx.deps.funstatTokens.list()).map((t) => funstatView(ctx.deps, t))),

  /** Новый токен сразу проверяется; недействительный всё равно сохраняется — итог виден в таблице. */
  create: adminProcedure
    .input(z.object({
      token: FunstatInput,
      note: z.string().trim().max(FUNSTAT_NOTE_MAX).default(''),
      enabled: z.boolean().default(true),
      rateLimit: FunstatRate.default(FUNSTAT_RATE_DEFAULT),
      expiresOn: z.iso.date().nullable().default(null),
    }))
    .mutation(async ({ ctx, input }) => {
      const t = await ctx.deps.funstatTokens.create({ id: newId(), ...input }, ctx.user.id);
      console.log(`funstat-токен ${t.id}: добавлен пользователем ${ctx.user.id}`);
      return funstatView(ctx.deps, await funstatCheck(ctx.deps, t));
    }),

  /** Не заданное остаётся прежним (expiresOn = null — снять дату); заданный новый токен проверяется сразу. */
  update: adminProcedure
    .input(TokenId.extend({
      token: FunstatInput.optional(),
      note: z.string().trim().max(FUNSTAT_NOTE_MAX).optional(),
      enabled: z.boolean().optional(),
      rateLimit: FunstatRate.optional(),
      expiresOn: z.iso.date().nullable().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { id, ...patch } = input;
      const before = await ctx.deps.funstatTokens.get(id);
      const t = before && (await ctx.deps.funstatTokens.update(id, patch));
      if (!before || !t) throw notFound();
      const replaced = t.token !== before.token;
      if (replaced) {
        console.log(`funstat-токен ${t.id}: значение заменено пользователем ${ctx.user.id}`);
        ctx.deps.funstat.forget(t.id);
      } else ctx.deps.funstat.invalidate();
      return funstatView(ctx.deps, replaced ? await funstatCheck(ctx.deps, t) : t);
    }),

  remove: adminProcedure.input(TokenId).mutation(async ({ ctx, input }) => {
    if (!(await ctx.deps.funstatTokens.remove(input.id))) throw notFound();
    ctx.deps.funstat.forget(input.id);
    console.log(`funstat-токен ${input.id}: удалён пользователем ${ctx.user.id}`);
    return { ok: true };
  }),

  /** Проверка по кнопке: бесплатный запрос к FunStat с этим токеном. */
  check: adminProcedure.input(TokenId).mutation(async ({ ctx, input }) => {
    const t = await ctx.deps.funstatTokens.get(input.id);
    if (!t) throw notFound();
    return funstatView(ctx.deps, await funstatCheck(ctx.deps, t));
  }),
});

/** Токен доступа — UUID; из вставленного текста берётся первый (вокруг могут быть пробелы, кавычки, «token=»). */
const TOKEN_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const Bytes = z.number().int().min(0).max(ARCHIVE_STORE_MAX_BYTES);

/** Вкладка «Хранилище файлов»: настройки, занятое место, квоты пользователей. */
async function storeAdminView(deps: Deps): Promise<ArchiveStoreAdminView> {
  const [settings, total, users, disk] = await Promise.all([deps.archiveStore.settings(), deps.archiveStore.total(), deps.archiveStore.users(), storeDisk()]);
  return { available: storeEnabled(), settings, used: total.used, files: total.files, disk, users };
}

/**
 * Хранилище архивов страниц на сервере ([userstorage] store-dir): «Настройки» → «Хранилище архивов». Квота по
 * умолчанию 0 — хранение запрещено всем, кому администратор не выдал свою квоту.
 */
/** Квоты не обещают больше свободного места на томе минус запас (storeQuotaFits) — иначе BAD_REQUEST STORE_OVERCOMMIT. */
async function checkQuotaFits(deps: Deps, next: (users: ArchiveStoreUserRow[], defaultQuota: number) => number) {
  const [settings, users, disk] = await Promise.all([deps.archiveStore.settings(), deps.archiveStore.users(), storeDisk()]);
  const before = storePromisedBytes(users, settings.defaultQuota);
  if (!storeQuotaFits(next(users, settings.defaultQuota), before, disk?.free ?? null)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'STORE_OVERCOMMIT' });
  }
}

const archiveStoreRouter = router({
  get: adminProcedure.query(({ ctx }) => storeAdminView(ctx.deps)),

  setSettings: adminProcedure
    .input(z.object({ defaultQuota: Bytes, totalLimit: Bytes, minFree: Bytes }))
    .mutation(async ({ ctx, input }) => {
      await checkQuotaFits(ctx.deps, (users) => storePromisedBytes(users, input.defaultQuota));
      await ctx.deps.archiveStore.setSettings(input, ctx.user.id);
      console.log(`хранилище архивов: настройки изменены администратором ${ctx.user.id} — квота по умолчанию ${input.defaultQuota}, предел ${input.totalLimit}, запас ${input.minFree}`);
      return storeAdminView(ctx.deps);
    }),

  /** Своя квота отмеченным пользователям; bytes = null — вернуть квоту по умолчанию, 0 — запретить. */
  setQuota: adminProcedure
    .input(z.object({ userIds: z.array(z.string().max(64)).min(1).max(500), bytes: Bytes.nullable() }))
    .mutation(async ({ ctx, input }) => {
      const ids: string[] = [];
      for (const id of new Set(input.userIds)) if (await ctx.deps.users.get(id)) ids.push(id);
      const picked = new Set(ids);
      await checkQuotaFits(ctx.deps, (users, def) => storePromisedBytes(users.map((u) => (picked.has(u.userId) ? { ...u, quota: input.bytes } : u)), def));
      const changed = ids.length ? await ctx.deps.archiveStore.setQuota(ids, input.bytes, ctx.user.id) : 0;
      console.log(`хранилище архивов: квота ${input.bytes === null ? 'по умолчанию' : input.bytes} — пользователей ${ids.length}, администратор ${ctx.user.id}`);
      return { changed, view: await storeAdminView(ctx.deps) };
    }),
});

export const adminRouter = router({
  /** null — не администратор. activity — ведётся ли таблица активности (нужна [project-db]). */
  config: authedProcedure.query(async ({ ctx }) => {
    if (!(await isAdmin(ctx.deps, ctx.user.id))) return null;
    // messaging — есть ли очередь бота-компаньона (в соло-режимах бота нет).
    // Управление квотами доступно и без службы захвата страниц.
    return { activity: ctx.deps.activity !== null, messaging: ctx.deps.notifier !== null, archiveStore: storeEnabled() };
  }),

  /** Последняя активность пользователей (user_activity), недавние первыми. Только имена процедур, без входа запросов. */
  activity: adminProcedure.query(async ({ ctx }) => {
    if (!ctx.deps.activity) return [];
    await flushActivity();
    return ctx.deps.activity.list();
  }),

  /**
   * Кому выдан токен: администратор вставляет токен (из журнала шлюза, из обращения пользователя) и видит его
   * владельца. Мутация, а не запрос — токен не попадает в адрес и в кеш запросов; в журнал он не пишется.
   */
  userByToken: adminProcedure.input(z.object({ token: z.string().max(200) })).mutation(async ({ ctx, input }) => {
    if (!ctx.deps.activity) throw notFound();
    const token = input.token.match(TOKEN_RE)?.[0].toLowerCase();
    if (!token) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_TOKEN' });
    return { users: await ctx.deps.activity.byToken(token) };
  }),

  /**
   * Сообщение отмеченным пользователям через бота-компаньона (очередь bot_notifications): предупредить работающих
   * об обновлении и т. п. Текст уходит как есть, простым текстом. В журнал — кто и скольким, без текста.
   * Ответ: sent — поставлено в очередь (доставляет бот), failed — не удалось поставить, missing — нет пользователя.
   */
  message: adminProcedure
    .input(z.object({
      userIds: z.array(z.string().max(64)).min(1).max(ADMIN_MESSAGE_USERS_MAX),
      text: z.string().trim().min(1).max(ADMIN_MESSAGE_MAX),
    }))
    .mutation(async ({ ctx, input }) => {
      const notifier = ctx.deps.notifier;
      if (!notifier) throw notFound();
      let sent = 0, failed = 0, missing = 0;
      for (const id of new Set(input.userIds)) {
        if (!isUuid(id) || !(await ctx.deps.users.get(id))) {
          missing++;
          continue;
        }
        try {
          await notifier.notify(id, { text: input.text });
          sent++;
        } catch (e) {
          failed++;
          console.error(`сообщение администратора: не поставлено в очередь для ${id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      console.log(`сообщение администратора ${ctx.user.id}: в очередь бота — ${sent}, не удалось — ${failed}, нет пользователя — ${missing}`);
      return { sent, failed, missing };
    }),

  /**
   * Подробная диагностика в журнал для отмеченных пользователей (diag.ts): ключ diag в users.settings.
   * Ответ — скольким записано.
   */
  setDiag: adminProcedure
    .input(z.object({ userIds: z.array(z.string().max(64)).min(1).max(ADMIN_MESSAGE_USERS_MAX), on: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      let changed = 0;
      for (const id of new Set(input.userIds)) {
        if (!isUuid(id) || !(await ctx.deps.users.get(id))) continue;
        await ctx.deps.users.updateSettings(id, input.on ? { diag: true } : {}, input.on ? [] : ['diag']);
        forgetDiag(id);
        changed++;
        console.log(`диагностика ${input.on ? 'включена' : 'выключена'} пользователю ${id} администратором ${ctx.user.id}`);
      }
      return { changed };
    }),

  vkTokens: vkTokensRouter,
  funstatTokens: funstatTokensRouter,
  archiveStore: archiveStoreRouter,
});
