import type { VkTokenState } from '@ft/shared';
import { vkErrorKind, vkRequest } from './request.ts';

// Проверка токена API VK: users.get без параметров. С токеном пользователя метод отвечает его владельцем, поэтому
// один запрос говорит и «токен действует», и чей он — так же токены проверяет рабочая программа
// D:\PyProjs\vk_friends\crawler.py (users.get при запуске, версия API 5.131). Отдельного метода проверки для
// токена пользователя у VK нет: secure.checkToken проверяет токен только своего приложения и требует его сервисный ключ.
//
// Итог: ok — действует; invalid — не действует (коды 5 / 18 / 27 / 28); captcha / validation — VK требует капчу или
// валидацию (14 / 17): токен цел, но работать им нельзя, пока владелец не пройдёт её в VK; error — проверить не
// удалось (нет связи, частота запросов, сбой VK) — о самом токене это ничего не говорит.

export interface VkCheck {
  state: VkTokenState;
  code: number | null;
  /** Текст VK либо NET / TIMEOUT / PARSE / «HTTP <статус>». */
  error: string | null;
  userId: string | null;
  userName: string | null;
}

/** Итог проверки по отказу VK с кодом code. */
export function checkOfError(code: number, error: string): VkCheck {
  const kind = vkErrorKind(code);
  const state: VkTokenState = kind === 'dead' ? 'invalid' : kind === 'captcha' ? 'captcha' : kind === 'validation' ? 'validation' : 'error';
  return { state, code, error: error || null, userId: null, userName: null };
}

export async function checkVkToken(token: string, cfg: { apiUrl: string; timeoutMs: number }): Promise<VkCheck> {
  const a = await vkRequest(cfg, 'users.get', {}, token);
  if (!a.ok) return a.code === null ? { state: 'error', code: null, error: a.error, userId: null, userName: null } : checkOfError(a.code, a.error);
  if (!Array.isArray(a.response)) return { state: 'error', code: null, error: 'PARSE', userId: null, userName: null };
  // Пустой список — токен принят, но пользователя за ним нет (ключ сообщества, сервисный ключ приложения).
  const u = a.response[0] as { id?: unknown; first_name?: unknown; last_name?: unknown } | undefined;
  const id = u && (typeof u.id === 'number' || typeof u.id === 'string') ? String(u.id) : null;
  const name = u ? [u.first_name, u.last_name].filter((p) => typeof p === 'string' && p).join(' ').slice(0, 200) : '';
  return { state: 'ok', code: null, error: null, userId: id && /^\d{1,19}$/.test(id) ? id : null, userName: name || null };
}
