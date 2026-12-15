import { z } from 'zod';

// JWT токены API FunStat — базы комментариев Telegram (раздел администратора «Настройки»): общие правила для
// сервера и страницы.

/** JWT: три части base64url через точку; заголовок — JSON, поэтому токен начинается с «eyJ». */
const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
export const FUNSTAT_TOKEN_MAX = 2048;
export const FUNSTAT_NOTE_MAX = 200;

/** Сколько запросов в секунду разрешено токену («Rate limit» в таблице). */
export const FUNSTAT_RATE_DEFAULT = 20;
export const FUNSTAT_RATE_MAX = 1000;
export const FunstatRate = z.number().int().min(1).max(FUNSTAT_RATE_MAX);

/** Токен из поля ввода; «Bearer » перед ним отбрасывается. null — на JWT не похоже. */
export function parseFunstatToken(input: string): string | null {
  const s = input.trim().replace(/^Bearer\s+/i, '');
  return s.length <= FUNSTAT_TOKEN_MAX && JWT_RE.test(s) ? s : null;
}

/** Токен для показа. Начало у всех JWT одинаковое (заголовок), поэтому различает их только конец. */
export const maskFunstatToken = (token: string): string => `eyJ…${token.slice(-8)}`;

/**
 * Что записано в самом JWT: uid — чей токен, expiresOn — день (UTC), в который истекает exp. Подпись не проверяется:
 * это подсказка для полей, действует ли токен — решает FunStat.
 */
export function funstatClaims(token: string): { uid: string | null; expiresOn: string | null } {
  try {
    const c = JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { uid?: unknown; exp?: unknown };
    const uid = typeof c.uid === 'string' || typeof c.uid === 'number' ? String(c.uid).slice(0, 64) : null;
    const day = typeof c.exp === 'number' ? new Date(c.exp * 1000).toISOString().slice(0, 10) : null;
    return { uid: uid || null, expiresOn: day && /^\d{4}-/.test(day) ? day : null };
  } catch {
    return { uid: null, expiresOn: null };
  }
}

/**
 * ok — действует; invalid — FunStat не принимает токен (401); error — проверить не удалось (о токене ничего не говорит).
 */
export const FunstatTokenState = z.enum(['ok', 'invalid', 'error']);
export type FunstatTokenState = z.infer<typeof FunstatTokenState>;

/** Срок токена вышел. Дата окончания — последний день работы, включительно, по UTC. */
export const funstatExpired = (expiresOn: string | null, now = Date.now()): boolean =>
  expiresOn !== null && expiresOn < new Date(now).toISOString().slice(0, 10);

/** Берёт ли пул токен в работу: включён, не просрочен и не отвергнут FunStat. Не проверявшийся — берёт. */
export const funstatInWork = (t: { enabled: boolean; expiresOn: string | null; checkState: FunstatTokenState | null }, now = Date.now()): boolean =>
  t.enabled && t.checkState !== 'invalid' && !funstatExpired(t.expiresOn, now);

/** Использование токена пулом с запуска сервера (в памяти процесса). */
export interface FunstatTokenUsage {
  requests: number;
  lastUsedAt: string | null;
  /** Пауза после ответа «слишком много запросов» (429) — до какого времени. */
  pausedUntil: string | null;
  /** Баланс владельца токена из последнего ответа FunStat: часть методов платные. null — ещё не приходил. */
  balance: number | null;
}

/** Строка таблицы токенов, как её видит администратор. */
export interface FunstatTokenView {
  id: string;
  tokenMask: string;
  /** uid из JWT. */
  uid: string | null;
  note: string;
  enabled: boolean;
  /** Запросов в секунду. */
  rateLimit: number;
  /** Дата окончания ГГГГ-ММ-ДД, включительно; null — не задана. */
  expiresOn: string | null;
  checkState: FunstatTokenState | null;
  /** Статус HTTP отказа FunStat. */
  checkCode: number | null;
  /** Текст отказа FunStat либо NET / TIMEOUT / PARSE. */
  checkError: string | null;
  checkedAt: string | null;
  createdAt: string;
  updatedAt: string;
  usage: FunstatTokenUsage;
}

/** Сколько сообщений пользователя и групп с его сообщениями знает FunStat. */
export interface FunstatUserCounts {
  messages: number;
  groups: number;
}
