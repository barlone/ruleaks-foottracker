import type { VkTokenState } from '@ft/shared';

// Проверка токена API VK: users.get без параметров. С токеном пользователя метод отвечает его владельцем, поэтому
// один запрос говорит и «токен действует», и чей он — так же токены проверяет рабочая программа
// D:\PyProjs\vk_friends\crawler.py (users.get при запуске, версия API 5.131). Отдельного метода проверки для
// токена пользователя у VK нет: secure.checkToken проверяет токен только своего приложения и требует его сервисный ключ.
//
// Ответ VK — всегда HTTP 200: {"response":[{id, first_name, last_name}]} либо
// {"error":{"error_code":N,"error_msg":"…"}}. Код 5 (User authorization failed) — токен не действует: отозван,
// истёк, сменён пароль, аккаунт заблокирован. Остальные коды (6 и 29 — частота запросов, 14 — капча, 10 — сбой VK…)
// о самом токене ничего не говорят: итог «проверить не удалось».
//
// Токен уходит в теле POST, не в адресе: адреса попадают в журналы прокси.

export const VK_API_VERSION = '5.131';

/** Коды «токен не действует»: 5 — отказ в авторизации, 27 / 28 — ключ сообщества / приложения недействителен. */
const INVALID_CODES = new Set([5, 27, 28]);

export interface VkCheck {
  state: VkTokenState;
  code: number | null;
  /** Текст VK либо NET / TIMEOUT / PARSE / «HTTP <статус>». */
  error: string | null;
  userId: string | null;
  userName: string | null;
}

const fail = (error: string): VkCheck => ({ state: 'error', code: null, error, userId: null, userName: null });

export async function checkVkToken(token: string, cfg: { apiUrl: string; timeoutMs: number }): Promise<VkCheck> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${cfg.apiUrl}/method/users.get`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: token, v: VK_API_VERSION }),
      redirect: 'manual',
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    return fail((e as Error)?.name === 'TimeoutError' ? 'TIMEOUT' : 'NET');
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Не JSON — отвечал не VK (прокси, заглушка провайдера): статус скажет больше, чем «не разобрать».
    return fail(res.ok ? 'PARSE' : `HTTP ${res.status}`);
  }
  if (!body || typeof body !== 'object') return fail('PARSE');

  const err = (body as { error?: unknown }).error;
  if (err && typeof err === 'object') {
    const code = Number((err as { error_code?: unknown }).error_code);
    const msg = String((err as { error_msg?: unknown }).error_msg ?? '').slice(0, 500);
    if (!Number.isInteger(code)) return fail('PARSE');
    return { state: INVALID_CODES.has(code) ? 'invalid' : 'error', code, error: msg || null, userId: null, userName: null };
  }

  const list = (body as { response?: unknown }).response;
  if (!Array.isArray(list)) return fail('PARSE');
  // Пустой список — токен принят, но пользователя за ним нет (ключ сообщества, сервисный ключ приложения).
  const u = list[0] as { id?: unknown; first_name?: unknown; last_name?: unknown } | undefined;
  const id = u && (typeof u.id === 'number' || typeof u.id === 'string') ? String(u.id) : null;
  const name = u ? [u.first_name, u.last_name].filter((p) => typeof p === 'string' && p).join(' ').slice(0, 200) : '';
  return { state: 'ok', code: null, error: null, userId: id && /^\d{1,19}$/.test(id) ? id : null, userName: name || null };
}
