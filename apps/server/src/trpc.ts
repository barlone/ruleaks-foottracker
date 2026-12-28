import { TtlCache } from './ttl-cache.ts';
import type {} from '@fastify/cookie'; // аугментация типов req.cookies / res.setCookie
import { initTRPC, TRPCError } from '@trpc/server';
import type { CreateFastifyContextOptions } from '@trpc/server/adapters/fastify';
import type { Access, User } from '@ft/shared';
import { isPollPath, noteActivity } from './activity.ts';
import { diagLog } from './diag.ts';
import { Slots } from './limits.ts';
import { config } from './config.ts';
import type { Deps } from './ports.ts';
import { Conflict, VersionConflict } from './ports.ts';

export interface Ctx {
  deps: Deps;
  req: CreateFastifyContextOptions['req'];
  res: CreateFastifyContextOptions['res'];
  sid: string | null;
  user: User | null;
}

// Доступ пользователя кэшируется: каждый запрос сайта не должен читать его из базы.
const accessCache = new TtlCache<{ bot: Deps['bot']; access?: Access }>(config.accessCacheMs);
setInterval(() => accessCache.sweep(), 60_000).unref();

export async function loadAccess(deps: Deps, tgId: string, fresh = false): Promise<Access> {
  const hit = accessCache.get(tgId);
  if (!fresh && hit?.bot === deps.bot && hit.access) return hit.access;
  // Запоздалый ответ не должен перезаписать более свежую проверку или вернуть вытесненный ключ.
  const entry: { bot: Deps['bot']; access?: Access } = { bot: deps.bot };
  accessCache.set(tgId, entry);
  entry.access = await deps.bot.getAccess(tgId);
  return entry.access;
}

/** Сессия запроса по cookie: sid и пользователь (или null). Нужна и вне tRPC — например, для раздачи тайлов карты. */
export async function sessionOf(deps: Deps, req: CreateFastifyContextOptions['req']): Promise<{ sid: string | null; userId: string | null }> {
  const raw = req.cookies[config.sessionCookie];
  const unsigned = raw ? req.unsignCookie(raw) : null;
  let sid = unsigned?.valid ? unsigned.value : null;
  // auth = none: входить не нужно, каждый запрос — от имени соло-пользователя.
  let userId = config.authMode === 'none' ? deps.soloUserId : null;
  if (sid && !userId) {
    const session = await deps.sessions.get(sid);
    // Вход по паролю: сессии других пользователей (оставшиеся от входа через бота) не принимаются.
    if (session && (config.authMode !== 'password-sha256' || session.userId === deps.soloUserId)) userId = session.userId;
    else sid = null;
  }
  return { sid, userId };
}

export function makeCreateContext(deps: Deps) {
  return async ({ req, res }: CreateFastifyContextOptions): Promise<Ctx> => {
    const { sid, userId } = await sessionOf(deps, req);
    const u = userId ? await deps.users.get(userId) : null;
    const user: User | null = u ? { ...u, access: await loadAccess(deps, u.tgId) } : null;
    return { deps, req, res, sid, user };
  };
}

// Машиночитаемый код ошибки — в message (NO_SESSION, SUBSCRIPTION_INACTIVE, VERSION_CONFLICT…).
// Необработанные ошибки (PostgreSQL, воркер, шлюз) наружу не раскрываются: в браузер уходит код INTERNAL,
// подробности — в журнале сервера (onError в index.ts); stack tRPC по умолчанию добавляет в ответ вне NODE_ENV=production.
const t = initTRPC.context<Ctx>().create({
  errorFormatter({ shape, error }) {
    const { stack: _stack, ...data } = shape.data;
    return { ...shape, message: error.code === 'INTERNAL_SERVER_ERROR' ? 'INTERNAL' : shape.message, data };
  },
});

export const router = t.router;

/** Переводит доменные ошибки репозиториев в коды tRPC. */
const mapErrors = t.middleware(async ({ next }) => {
  const r = await next();
  if (!r.ok) {
    const cause = r.error.cause;
    if (cause instanceof VersionConflict) {
      throw new TRPCError({ code: 'CONFLICT', message: 'VERSION_CONFLICT', cause });
    }
    if (cause instanceof Conflict) {
      throw new TRPCError({ code: 'CONFLICT', message: cause.message, cause });
    }
    if (cause instanceof Error && cause.message === 'NOT_FOUND') {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    }
    if (cause instanceof Error && cause.message === 'BAD_ID') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_ID' });
    }
  }
  return r;
});

export const publicProcedure = t.procedure.use(mapErrors);

/** Нужна сессия. Чтение своих и расшаренных объектов доступно и без подписки. */
export const authedProcedure = publicProcedure.use(({ ctx, path, next }) => {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'NO_SESSION' });
  // Отметка «пользователь работает» (user_activity) — в начале: долгая операция тоже работа.
  noteActivity(ctx.user.id, path);
  const user = ctx.user;
  if (!user.settings.diag) return next({ ctx: { ...ctx, user } });
  // Диагностика включена администратором: имя процедуры, время и исход — без входных данных.
  const started = Date.now();
  return next({ ctx: { ...ctx, user } }).then((r) => {
    // Удачные фоновые опросы (ход задания раз в секунду) журнал не засоряют.
    if (!r.ok || !isPollPath(path)) diagLog(user.id, `${path} — ${Date.now() - started} мс, ${r.ok ? 'ok' : `${r.error.code} ${r.error.message.slice(0, 200)}`}`);
    return r;
  });
});

const exportsInFlight = new Slots(2, 1);
const packageExports = new Slots(1, 1);
export const importsInFlight = new Slots(1, 1);
const scanQueries = new Slots(24, 16);
export const exportProcedure = authedProcedure.use(({ ctx, next }) => exportsInFlight.run(ctx.user.id, () => next()));
export const packageProcedure = exportProcedure.use(({ ctx, next }) => packageExports.run(ctx.user.id, () => next()));
export const scanProcedure = authedProcedure.use(({ ctx, next }) => scanQueries.run(ctx.user.id, () => next()));

/** Нужна активная подписка: поиск и любые изменения. */
export const activeProcedure = authedProcedure.use(({ ctx, next }) => {
  if (!ctx.user.access.active) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'SUBSCRIPTION_INACTIVE' });
  }
  return next();
});

const OPENNESS = { private: 0, shared: 1, public: 2 } as const;

/** Открыть объект шире может только пользователь с действующим доступом, закрыть — и без него (отзыв выданного). */
export function checkOpening(user: User, from: keyof typeof OPENNESS, to: keyof typeof OPENNESS) {
  if (OPENNESS[to] > OPENNESS[from] && !user.access.active) throw new TRPCError({ code: 'FORBIDDEN', message: 'SUBSCRIPTION_INACTIVE' });
}

/** Администратор сайта: users.admin; в соло-режимах — единственный пользователь. */
export async function isAdmin(deps: Deps, userId: string): Promise<boolean> {
  return deps.soloUserId === userId || (await deps.users.isAdmin(userId));
}

/** Раздел администратора. Остальным — NOT_FOUND: раздела для них нет. */
export const adminProcedure = authedProcedure.use(async ({ ctx, next }) => {
  if (!(await isAdmin(ctx.deps, ctx.user.id))) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
  return next();
});
