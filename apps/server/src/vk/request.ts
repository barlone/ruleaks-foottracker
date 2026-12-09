// Один запрос к API VK и разбор ответа. Общий для проверки токена (check.ts) и пула (pool.ts).
//
// Ответ VK — всегда HTTP 200: {"response": …} либо {"error":{"error_code":N,"error_msg":"…", …}}.
// Токен уходит в теле POST (application/x-www-form-urlencoded), не в адресе: адреса попадают в журналы прокси.
// Сверено с dev.vk.com/ru/api/api-requests и настоящим API (2026-12-09).

export const VK_API_VERSION = '5.131';

export type VkAnswer =
  | { ok: true; response: unknown }
  /** Отказ VK: код и текст ошибки API. */
  | { ok: false; code: number; error: string }
  /** Ответа VK нет: NET, TIMEOUT, PARSE или «HTTP <статус>» (отвечал не VK — прокси, заглушка провайдера). */
  | { ok: false; code: null; error: string };

export async function vkRequest(
  cfg: { apiUrl: string; timeoutMs: number },
  method: string,
  params: Record<string, string>,
  token: string,
  signal?: AbortSignal,
): Promise<VkAnswer> {
  const fail = (error: string): VkAnswer => ({ ok: false, code: null, error });
  let res: Response;
  let text: string;
  try {
    const timeout = AbortSignal.timeout(cfg.timeoutMs);
    res = await fetch(`${cfg.apiUrl}/method/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      // v в params — своя версия API для этого вызова (диагностика); токен подменить нельзя.
      body: new URLSearchParams({ v: VK_API_VERSION, ...params, access_token: token }),
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    text = await res.text();
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    return fail((e as Error)?.name === 'TimeoutError' ? 'TIMEOUT' : 'NET');
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(res.ok ? 'PARSE' : `HTTP ${res.status}`);
  }
  if (!body || typeof body !== 'object') return fail('PARSE');

  const err = (body as { error?: unknown }).error;
  if (err && typeof err === 'object') {
    const code = Number((err as { error_code?: unknown }).error_code);
    if (!Number.isInteger(code)) return fail('PARSE');
    return { ok: false, code, error: String((err as { error_msg?: unknown }).error_msg ?? '').slice(0, 500) };
  }
  if (!('response' in body)) return fail('PARSE');
  return { ok: true, response: (body as { response: unknown }).response };
}

/**
 * Что код ошибки VK говорит о токене (dev.vk.com/ru/reference/errors):
 *   dead       — токен не действует: 5 авторизация не удалась, 18 страница удалена или заблокирована,
 *                27 / 28 ключ сообщества / приложения недействителен;
 *   captcha    — 14: VK требует капчу. Пройти её сервер не может (старый способ с картинкой не поддерживается,
 *                нужен человек) — токен выводится из работы до проверки администратором;
 *   validation — 17: VK требует валидации пользователя в браузере — то же;
 *   rate       — 6: слишком много запросов в секунду. Токен исправен: пауза и повтор;
 *   flood      — 9: слишком много однотипных действий — метод этим токеном не звать какое-то время;
 *   limit      — 29: количественный (суточный) лимит метода — метод этим токеном не звать до сброса;
 *   vk         — 1 / 10: сбой на стороне VK, повторить позже;
 *   request    — остальное (15 доступ запрещён, 30 приватный профиль, 100 параметр, 113 нет пользователя…):
 *                дело в запросе, а не в токене.
 */
export type VkErrorKind = 'dead' | 'captcha' | 'validation' | 'rate' | 'flood' | 'limit' | 'vk' | 'request';

export function vkErrorKind(code: number): VkErrorKind {
  switch (code) {
    case 5: case 18: case 27: case 28: return 'dead';
    case 14: return 'captcha';
    case 17: return 'validation';
    case 6: return 'rate';
    case 9: return 'flood';
    case 29: return 'limit';
    case 1: case 10: return 'vk';
    default: return 'request';
  }
}
