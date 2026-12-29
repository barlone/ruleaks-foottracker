import type { FastifyRequest } from 'fastify';
import { config } from '../config.ts';
import type { Deps, GuestAccess } from '../ports.ts';
import type { PublicObject } from '../public/view.ts';

// Чтение по гостевому доступу. Решает каждый запрос заново: сеанс браузера (cookie) → действующая строка
// guest_grants → объект не удалён и не «Личный». Отзыв, истёкший срок и закрытие объекта действуют сразу.

/** Сколько живёт сеанс гостя в браузере. Дальше он снова нажимает ссылку на бота — и бот снова сверяет, кто это. */
export const GUEST_SESSION_MS = 24 * 60 * 60_000;

/** Гостевой доступ держится на боте и общем с ним секрете: в соло-режимах и без [telegram] login-secret его нет. */
export const guestsEnabled = () => config.authMode === 'internal' && !!config.loginSecret;

export function guestSid(req: FastifyRequest): string | null {
  const raw = req.cookies[config.guestCookie];
  const unsigned = raw ? req.unsignCookie(raw) : null;
  return unsigned?.valid ? unsigned.value : null;
}

/** Доступ, который открывает этот браузер, или null. */
export async function guestAccess(deps: Deps, req: FastifyRequest, code: string): Promise<GuestAccess | null> {
  const sid = guestsEnabled() ? guestSid(req) : null;
  return sid ? deps.guests.bySession(sid, code) : null;
}

/** Объект гостевого доступа; null — удалён или владелец сделал его личным. */
export async function guestObject(deps: Deps, { kind, objectId }: GuestAccess): Promise<PublicObject | null> {
  const open = <T extends { visibility: string }>(x: T | null) => (x && x.visibility !== 'private' ? x : null);
  if (kind === 'dossier') {
    const obj = open(await deps.dossiers.get(objectId));
    return obj && { kind, obj };
  }
  if (kind === 'investigation') {
    const obj = open(await deps.investigations.get(objectId));
    return obj && { kind, obj };
  }
  const obj = open(await deps.lists.get(objectId));
  return obj && { kind, obj };
}
