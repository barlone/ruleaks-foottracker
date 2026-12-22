import { z } from 'zod';
import { appConfig } from '../config.ts';
import type { Deps } from '../ports.ts';
import { abortable, pause, waitDone } from '../search/wait.ts';

// Работа вида gateway — «выполни эти запросы к шлюзу и верни ответы»: её делает сервер сайта (execGatewayWork) или
// внешний воркер dsStalkerWorker (executors/gateway.py — тот же порядок: запрос, опрос job.results до готовности,
// пауза после сбоя). Формы ниже — часть протокола /worker/v1: менять только вместе с воркером.

/** Запрос к шлюзу, подготовленный сайтом: путь метода, его параметры и путь опроса тяжёлого поиска. */
export interface GatewayCall {
  path: string;
  params: Record<string, string>;
  poll: string;
}

/** Шаг: запросы по порядку; null — запроса нет (сайт не смог его составить), ответом будет null. */
export interface GatewayWork {
  calls: (GatewayCall | null)[];
  /**
   * После стольких сбоев в этом шаге остальные запросы не выполняются (их ответ — null): задание всё равно
   * остановится — сайт считает сбои подряд по всем шагам.
   */
  maxFails: number;
}

/** Что нужно исполнителю на всё задание. Токен — владельца задания; у воркера живёт только в памяти. */
export interface GatewayContext {
  baseUrl: string;
  token: string;
  minIntervalMs: number;
  timeoutMs: number;
  pollIntervalMs: number;
  jobTimeoutMs: number;
  /** Пауза после запроса, на который шлюз ответил ошибкой (кроме «неверные параметры»). */
  failPauseMs: number;
}

/** Ответ на запрос: итоговое тело ответа шлюза или ошибка (code — код шлюза, если он отказал по делу). */
export type GatewayOutcome = { ok: true; body: unknown } | { ok: false; error: string; code?: number };

/** Результат шага — по ответу на каждый запрос, в том же порядке; null — запрос не выполнялся. */
export const GatewayResult = z.object({
  outcomes: z.array(z.union([
    z.null(),
    z.object({ ok: z.literal(true), body: z.unknown() }),
    z.object({ ok: z.literal(false), error: z.string().max(2000), code: z.number().int().optional() }),
  ])).max(200),
});
export type GatewayResult = z.infer<typeof GatewayResult>;

/** Код шлюза «неверные параметры»: значение не годится для поиска — это не сбой шлюза, повтор ничего не изменит. */
export const GATEWAY_BAD_PARAMS = 2;
/** Код ответа воркера (не шлюза): ответ шлюза получен, но не поместился в запрос к сайту (HTTP 413). */
export const GATEWAY_TOO_BIG = 413;
/** Пауза после ошибки шлюза: перегрузка обычно проходит за секунды. */
export const GATEWAY_FAIL_PAUSE_MS = 5_000;

export function gatewayContext(token: string): GatewayContext {
  const api = appConfig.api;
  return {
    baseUrl: appConfig.workers.gatewayUrl, token,
    minIntervalMs: api.minIntervalMs, timeoutMs: api.timeoutMs, pollIntervalMs: api.pollIntervalMs, jobTimeoutMs: api.jobTimeoutMs,
    failPauseMs: GATEWAY_FAIL_PAUSE_MS,
  };
}

async function call(deps: Deps, token: string, c: GatewayCall, signal: AbortSignal): Promise<GatewayOutcome> {
  try {
    const first = await abortable(deps.gateway.start(token, c.path, c.params), signal);
    if (first.state === 'failed') return { ok: false, error: first.error, code: first.code };
    const service = c.poll.startsWith('/tgcmnts/') ? 'tgcmnts' : 'ruleaks';
    return { ok: true, body: await waitDone(deps.gateway, token, service, first, appConfig.api.jobTimeoutMs, signal) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Шаг на сервере сайта. null — прервано по signal. */
export async function execGatewayWork(deps: Deps, token: string, work: GatewayWork, signal: AbortSignal): Promise<GatewayResult | null> {
  const outcomes: GatewayResult['outcomes'] = [];
  let fails = 0;
  const giveUp = (n: number) => n >= work.maxFails;
  for (const c of work.calls) {
    if (!c || giveUp(fails)) {
      outcomes.push(null);
      continue;
    }
    const res = await call(deps, token, c, signal);
    if (signal.aborted) return null;
    outcomes.push(res);
    if (res.ok) fails = 0;
    else if (res.code !== GATEWAY_BAD_PARAMS && !giveUp(++fails)) {
      await pause(GATEWAY_FAIL_PAUSE_MS, signal).catch(() => {});
      if (signal.aborted) return null;
    }
  }
  return { outcomes };
}
