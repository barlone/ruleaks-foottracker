import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { LoginLink, verifyLoginLink } from '../adapters/login-link.ts';
import { config } from '../config.ts';
import { authedProcedure, loadAccess, publicProcedure, router, type Ctx } from '../trpc.ts';

// Способ входа — [config] auth:
// internal — через бота: кнопка и QR-код ведут на t.me/<bot>?start=command_auth_foottracker (botLink), бот в ответ
//   присылает кнопку с подписанной одноразовой ссылкой /login?… → loginWithLink создаёт сессию.
//   dev-вход без бота:
//   1) start → nonce;
//   2) devConfirm подтверждает его вместо бота;
//   3) status опрашивается страницей входа; на confirmed сервер создаёт сессию и ставит cookie.
//   Nonce виден в ссылке и QR-коде, поэтому сам по себе сессию не даёт: start ставит браузеру httpOnly-cookie
//   с HMAC(nonce), и status принимает nonce только вместе с ней — чужой браузер, узнавший nonce, получает «expired».
// password-sha256 — один пользователь, password сверяет sha256 пароля с конфигом и ставит cookie.
// none — входа нет: контекст запроса всегда содержит соло-пользователя (см. trpc.ts).

const cookieOpts = {
  path: '/',
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: config.secureCookie,
  signed: true,
  maxAge: config.sessionTtlMs / 1000,
};
/** Удаление — с теми же Secure и Path: cookie с префиксом __Host- браузер стирает только ответом с Secure. */
const clearOpts = { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: config.secureCookie };

/** Процедуры входа через бота недоступны в других режимах. */
const botProcedure = publicProcedure.use(({ next }) => {
  if (config.authMode !== 'internal') throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
  return next();
});

// Перебор пароля: не больше MAX_FAILS неудачных попыток с адреса за окно, каждая неудача — с задержкой.
// Пользователь один, поэтому есть и общий предел MAX_GLOBAL_FAILS на все адреса: перебор со сменой адресов (или с
// подделанным X-Forwarded-For) упирается в него. Он же ограничивает память: за окно в fails попадает не больше
// MAX_GLOBAL_FAILS адресов, а устаревшие убирает таймер, даже если с адреса больше не приходят.
// Цена: пока идёт перебор, новый вход по паролю закрыт и для владельца (открытые сессии работают).
const FAIL_WINDOW_MS = 60_000;
const MAX_FAILS = 5;
const MAX_GLOBAL_FAILS = 60;
const fails = new Map<string, number[]>();
let globalFails: number[] = [];

const fresh = (list: number[], now: number) => list.filter((t) => now - t < FAIL_WINDOW_MS);

function recentFails(ip: string): number[] {
  const list = fresh(fails.get(ip) ?? [], Date.now());
  if (list.length) fails.set(ip, list);
  else fails.delete(ip);
  return list;
}

function sweepFails() {
  const now = Date.now();
  globalFails = fresh(globalFails, now);
  for (const [ip, list] of fails) {
    const left = fresh(list, now);
    if (left.length) fails.set(ip, left);
    else fails.delete(ip);
  }
}

setInterval(sweepFails, FAIL_WINDOW_MS).unref();

const tooManyFails = (ip: string) => recentFails(ip).length >= MAX_FAILS || fresh(globalFails, Date.now()).length >= MAX_GLOBAL_FAILS;

function recordFail(ip: string) {
  const now = Date.now();
  fails.set(ip, [...recentFails(ip), now]);
  globalFails = [...fresh(globalFails, now), now];
}

function passwordMatches(password: string): boolean {
  const got = createHash('sha256').update(password, 'utf8').digest();
  return timingSafeEqual(got, Buffer.from(config.passwordSha256, 'hex'));
}

async function startSession(ctx: Ctx, userId: string) {
  setSessionCookie(ctx, await ctx.deps.sessions.create(userId, config.sessionTtlMs));
}

function setSessionCookie(ctx: Ctx, sid: string) {
  ctx.res.setCookie(config.sessionCookie, sid, cookieOpts);
  clearLegacyCookies(ctx);
}

/** Cookie под прежними именами (до префикса __Host-) сервер уже не читает — стереть, чтобы не висели до срока. */
function clearLegacyCookies(ctx: Ctx) {
  for (const name of config.legacyCookies) if (ctx.req.cookies[name] !== undefined) ctx.res.clearCookie(name, clearOpts);
}

/** Cookie, привязывающая запрос входа к браузеру, который его начал: HMAC от nonce на секрете сервера. */
const LOGIN_COOKIE = config.loginCookie;
const loginCookieOpts = { ...cookieOpts, signed: false, maxAge: config.loginTtlMs / 1000 };
const loginBinding = (nonce: string) => createHmac('sha256', config.cookieSecret).update(nonce).digest('base64url');

function loginBound(ctx: Ctx, nonce: string): boolean {
  const got = ctx.req.cookies[LOGIN_COOKIE];
  if (!got) return false;
  const want = loginBinding(nonce);
  return got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

export const authRouter = router({
  me: publicProcedure.query(({ ctx }) => ctx.user),

  /** Способ входа ([config] auth): страница входа и кнопка «Выйти» зависят от него. */
  mode: publicProcedure.query(() => config.authMode),

  /** Имя бота ([telegram] bot-username, без «@») — для ссылок на бота в интерфейсе (продление подписки). */
  botUsername: publicProcedure.query(() => config.botUsername),

  /** auth = password-sha256: вход единственного пользователя по паролю. */
  password: publicProcedure.input(z.object({ password: z.string().min(1).max(1024) })).mutation(async ({ ctx, input }) => {
    if (config.authMode !== 'password-sha256' || !ctx.deps.soloUserId) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    const ip = ctx.req.ip;
    if (tooManyFails(ip)) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'TOO_MANY_ATTEMPTS' });
    if (!passwordMatches(input.password)) {
      recordFail(ip);
      await new Promise((r) => setTimeout(r, 700));
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'BAD_PASSWORD' });
    }
    fails.delete(ip);
    await startSession(ctx, ctx.deps.soloUserId);
    return true;
  }),

  /** Ссылка в бота: по параметру command_auth_foottracker бот сам присылает одноразовую ссылку входа. */
  botLink: publicProcedure.query(() =>
    config.authMode === 'internal' ? `https://t.me/${config.botUsername}?start=command_auth_foottracker` : null,
  ),

  start: botProcedure.mutation(async ({ ctx }) => {
    // Запрос входа нужен только dev-входу; без него (прод) процедуры нет — анонимам нечего заводить в памяти сервера.
    if (!ctx.deps.bot.devLogin) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    const r = await ctx.deps.bot.createLoginRequest({ userAgent: ctx.req.headers['user-agent'] });
    ctx.res.setCookie(LOGIN_COOKIE, loginBinding(r.nonce), loginCookieOpts);
    return r;
  }),

  status: botProcedure.input(z.object({ nonce: z.string().min(10).max(64) })).query(async ({ ctx, input }) => {
    // Без cookie этого браузера nonce не принимается — и не расходуется: настоящий браузер ещё войдёт.
    if (!ctx.deps.bot.devLogin || !loginBound(ctx, input.nonce)) return { status: 'expired' as const };
    const r = await ctx.deps.bot.getLoginRequest(input.nonce);
    if (r.status !== 'confirmed') return { status: r.status };
    // Сначала пользователь и сессия, потом nonce помечается использованным: если база откажет посреди,
    // подтверждение бота не пропадает — следующий опрос повторит вход. Cookie ставятся последними.
    const { id } = await ctx.deps.users.upsertByTgId({ tgId: r.tgId, displayName: r.displayName, username: r.username });
    await loadAccess(ctx.deps, r.tgId, true);
    const sid = await ctx.deps.sessions.create(id, config.sessionTtlMs);
    await ctx.deps.bot.consumeLoginRequest(input.nonce);
    setSessionCookie(ctx, sid);
    ctx.res.clearCookie(LOGIN_COOKIE, clearOpts);
    return { status: 'confirmed' as const };
  }),

  /**
   * Вход по подписанной ссылке из бота (adapters/login-link.ts): подпись, срок и одноразовость проверены —
   * пользователь создаётся/обновляется (имя и ник — если бот их передал), ставится cookie сессии.
   */
  loginWithLink: botProcedure.input(LoginLink).mutation(async ({ ctx, input }) => {
    if (!config.loginSecret) throw new TRPCError({ code: 'NOT_FOUND', message: 'LINK_LOGIN_DISABLED' });
    const v = verifyLoginLink(config.loginSecret, input, config.loginLinkTtlMs);
    if (!v.ok) throw new TRPCError({ code: 'UNAUTHORIZED', message: v.code });
    const { id } = await ctx.deps.users.upsertByTgId({ tgId: input.tg, displayName: input.name || null, username: input.nick || null });
    await loadAccess(ctx.deps, input.tg, true);
    await startSession(ctx, id);
    return true;
  }),

  /** Заново прочитать доступ, минуя кэш (после привязки токена в боте). */
  refreshAccess: authedProcedure.mutation(({ ctx }) => loadAccess(ctx.deps, ctx.user.tgId, true)),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    if (ctx.sid) await ctx.deps.sessions.delete(ctx.sid);
    ctx.res.clearCookie(config.sessionCookie, clearOpts);
    clearLegacyCookies(ctx);
    return true;
  }),

  logoutEverywhere: authedProcedure.mutation(async ({ ctx }) => {
    await ctx.deps.sessions.deleteAllForUser(ctx.user.id);
    ctx.res.clearCookie(config.sessionCookie, clearOpts);
    return true;
  }),

  /**
   * Какой вход без бота доступен: profiles — демо-учётки, tgid — по Telegram ID пользователя сайта, null — никакого.
   * quickTgId — ID для кнопки «Войти как …» ([config] dev-quick-login-tg-id), только когда dev-вход по ID включён.
   */
  devLogin: publicProcedure.query(({ ctx }) => ({
    mode: ctx.deps.bot.devLogin,
    quickTgId: ctx.deps.bot.devLogin === 'tgid' && config.devQuickLoginTgId ? config.devQuickLoginTgId : null,
  })),

  /** dev: подтверждает вход вместо бота (демо-учётка или пользователь сайта по Telegram ID). */
  devConfirm: botProcedure
    .input(z.union([
      z.object({ nonce: z.string(), profile: z.enum(['active', 'expired', 'colleague']) }),
      z.object({ nonce: z.string(), tgId: z.string().trim().regex(/^\d{1,20}$/, 'Telegram ID — только цифры') }),
    ]))
    .mutation(async ({ ctx, input }) => {
      if (!ctx.deps.bot.devLogin) throw new TRPCError({ code: 'NOT_FOUND' });
      const { nonce, ...who } = input;
      const r = await ctx.deps.bot.devConfirm(nonce, who);
      if (!r.ok) throw new TRPCError({ code: 'BAD_REQUEST', message: r.error });
      return true;
    }),
});
