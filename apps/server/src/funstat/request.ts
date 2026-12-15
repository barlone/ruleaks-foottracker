import type { FunstatTokenState } from '@ft/shared';

// Один запрос к API FunStat и разбор ответа — для пула (pool.ts).
//
// Контракт — funstatbot.info/swagger/v1/swagger.json (OpenAPI «funstat API v1»): только GET, токен — в заголовке
// Authorization: Bearer <JWT>. Удача — HTTP 200 с JSON: {success, tech, data} (tech.current_ballance — баланс после
// запроса, tech.request_cost — его цена), у счётчиков — просто число. Отказ — application/problem+json
// {title, status, detail?}. Рабочая программа D:\PyProjs\FunStatTgIdsMsgCnts считает отказом 403 и ответ с другим
// статусом HTTP, в теле которого status = 403, — так же и здесь.

export type FunstatParams = Record<string, string | number | boolean | readonly (string | number)[] | undefined>;

export type FunstatAnswer =
  | { ok: true; body: unknown }
  /** Отказ FunStat. retryAfterMs — из заголовка Retry-After, если он есть. */
  | { ok: false; status: number; error: string; retryAfterMs: number | null }
  /** Ответа нет: NET, TIMEOUT или PARSE (200 не с JSON). */
  | { ok: false; status: null; error: 'NET' | 'TIMEOUT' | 'PARSE' };

export interface FunstatCheck {
  state: FunstatTokenState;
  code: number | null;
  error: string | null;
}

/** Итог проверки по ответу: 401 — токен не принят, прочие отказы о самом токене ничего не говорят. */
export function checkOfAnswer(a: FunstatAnswer): FunstatCheck {
  if (a.ok) return { state: 'ok', code: null, error: null };
  return { state: a.status === 401 ? 'invalid' : 'error', code: a.status, error: a.error };
}

function retryAfter(value: string | null): number | null {
  if (!value) return null;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** path — путь метода (/api/v1/…). Массив в params повторяет параметр: id=1&id=2. */
export async function funstatRequest(
  cfg: { apiUrl: string; timeoutMs: number },
  path: string,
  params: FunstatParams,
  token: string,
  signal?: AbortSignal,
): Promise<FunstatAnswer> {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    for (const x of Array.isArray(v) ? v : [v]) query.append(k, String(x));
  }
  let res: Response;
  let text: string;
  try {
    const timeout = AbortSignal.timeout(cfg.timeoutMs);
    res = await fetch(`${cfg.apiUrl}${path}${query.size ? `?${query}` : ''}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    text = await res.text();
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    return { ok: false, status: null, error: (e as Error)?.name === 'TimeoutError' ? 'TIMEOUT' : 'NET' };
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (res.status === 200) return body === undefined ? { ok: false, status: null, error: 'PARSE' } : { ok: true, body };

  const problem = (body && typeof body === 'object' ? body : {}) as { status?: unknown; title?: unknown; detail?: unknown };
  const error = [problem.title, problem.detail].filter((x) => typeof x === 'string' && x).join(': ').slice(0, 500);
  return {
    ok: false,
    status: problem.status === 403 ? 403 : res.status,
    error: error || `HTTP ${res.status}`,
    retryAfterMs: retryAfter(res.headers.get('retry-after')),
  };
}
