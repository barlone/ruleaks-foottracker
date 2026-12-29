import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { guestPath, type GuestLink } from '@ft/shared';
import { checkOnce, type LoginLinkFail } from '../adapters/login-link.ts';
import type { AuthGuard } from '../auth-guard.ts';

// Одноразовая ссылка гостя. Бот выдаёт её тому, чей Telegram ID указан в гостевом доступе:
//   https://<сайт>/g/<код>?tg=…&ts=…&n=…&sig=…[&name=…][&nick=…]
//   sig = base64url(HMAC-SHA256(secret, "guest" \n код \n tg \n ts \n n \n name \n nick))
// Секрет, срок и одноразовость — как у ссылки входа (adapters/login-link.ts). Первая строка «guest» разделяет подписи:
// у ссылки входа там Telegram ID (цифры), поэтому ссылка гостя не станет входом на сайт, и наоборот.

type Unsigned = Omit<GuestLink, 'sig'>;

const payload = (l: Unsigned) => ['guest', l.code, l.tg, l.ts, l.n, l.name ?? '', l.nick ?? ''].join('\n');

export const signGuestLink = (secret: string, l: Unsigned) => createHmac('sha256', secret).update(payload(l), 'utf8').digest('base64url');

/** Готовая ссылка — для тестов и npm run guest-link (бот собирает такую же). */
export function makeGuestLink(secret: string, site: string, code: string, tg: string, extra: { name?: string; nick?: string } = {}, now = Date.now()): string {
  const l: Unsigned = { code, tg, ts: String(Math.floor(now / 1000)), n: randomBytes(16).toString('base64url'), ...extra };
  const query = Object.entries({ tg: l.tg, ts: l.ts, n: l.n, sig: signGuestLink(secret, l), name: l.name, nick: l.nick })
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(v!)}`)
    .join('&');
  return `${site.replace(/\/+$/, '')}${guestPath(code)}?${query}`;
}

/** Подпись — первой: неподписанной ссылкой нельзя ни «сжечь» одноразовую строку, ни узнать, была ли она. */
export async function verifyGuestLink(guard: AuthGuard, secret: string, link: GuestLink, ttlMs: number, now = Date.now()): Promise<{ ok: true } | { ok: false; code: LoginLinkFail }> {
  if (!secret) return { ok: false, code: 'BAD_LINK' };
  const want = Buffer.from(signGuestLink(secret, link));
  const got = Buffer.from(link.sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, code: 'BAD_LINK' };
  return checkOnce(guard, `guest:${link.tg}:${link.n}`, link.ts, ttlMs, now);
}
