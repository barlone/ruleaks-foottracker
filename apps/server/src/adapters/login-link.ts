import type { AuthGuard } from '../auth-guard.ts';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { z } from 'zod';
import { LoginLinkFields } from '@ft/shared';

// Вход по ссылке из бота. Бот по команде пользователя собирает ссылку
//   https://<сайт>/login?tg=<Telegram ID>&ts=<unix-секунды>&n=<случайная строка>&sig=<подпись>[&name=…][&nick=…]
// и подписывает её HMAC-SHA256 на секрете, общем с сайтом ([telegram] login-secret). Промежуточных сервисов и
// таблиц нет: подпись доказывает, что ссылку выдал бот, а Telegram — что команду дал владелец chat_id.
// Строка подписи (поля через перевод строки, отсутствующие name/nick — пустые):
//   tg \n ts \n n \n name \n nick
// sig — base64url без «=». Ссылка одноразовая (n запоминается до истечения срока) и живёт login-link-ttl-sec.

export const LoginLink = LoginLinkFields;
export type LoginLink = z.infer<typeof LoginLink>;

export type LoginLinkFail = 'BAD_LINK' | 'LINK_EXPIRED' | 'LINK_USED';

/** Насколько ts может опережать часы сервера (рассинхрон часов бота и сайта). */
const FUTURE_SKEW_MS = 60_000;

/** Строка, которую подписывают бот и сайт. */
export const loginLinkPayload = (l: Omit<LoginLink, 'sig'>) => [l.tg, l.ts, l.n, l.name ?? '', l.nick ?? ''].join('\n');

export const signLoginLink = (secret: string, l: Omit<LoginLink, 'sig'>) =>
  createHmac('sha256', secret).update(loginLinkPayload(l), 'utf8').digest('base64url');

/** Готовая ссылка — для проверки и dev-инструмента (бот собирает такую же). */
export function makeLoginLink(secret: string, site: string, tg: string, extra: { name?: string; nick?: string } = {}, now = Date.now()): string {
  const l: Omit<LoginLink, 'sig'> = { tg, ts: String(Math.floor(now / 1000)), n: randomBytes(16).toString('base64url'), ...extra };
  // Пробел кодируется как %20, а не «+»: не все разборщики адреса переводят «+» обратно в пробел, и подпись не сойдётся.
  const query = Object.entries({ ...l, sig: signLoginLink(secret, l) })
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(v!)}`)
    .join('&');
  return `${site.replace(/\/+$/, '')}/login?${query}`;
}

/**
 * Проверяет подпись, срок и одноразовость; принятая ссылка сразу помечается использованной.
 * Подпись сверяется первой: по неподписанной ссылке нельзя ни «сжечь» nonce, ни узнать, был ли он.
 */
export async function verifyLoginLink(guard: AuthGuard, secret: string, link: LoginLink, ttlMs: number, now = Date.now()): Promise<{ ok: true } | { ok: false; code: LoginLinkFail }> {
  if (!secret) return { ok: false, code: 'BAD_LINK' };
  const want = Buffer.from(signLoginLink(secret, link));
  const got = Buffer.from(link.sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, code: 'BAD_LINK' };
  return checkOnce(guard, link.tg + ':' + link.n, link.ts, ttlMs, now);
}

/** Срок и одноразовость ссылки, подпись которой уже проверена (общее со ссылкой гостя — guest/link.ts). */
export async function checkOnce(guard: AuthGuard, key: string, ts: string, ttlMs: number, now: number): Promise<{ ok: true } | { ok: false; code: LoginLinkFail }> {
  const issued = Number(ts) * 1000;
  if (issued > now + FUTURE_SKEW_MS || issued + ttlMs <= now) return { ok: false, code: 'LINK_EXPIRED' };
  if (!await guard.consume('link', key, issued + ttlMs)) return { ok: false, code: 'LINK_USED' };
  return { ok: true };
}
