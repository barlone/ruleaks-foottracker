import { appConfig } from '../config.ts';
import type { GatewayAnswer, SearchGateway } from '../ports.ts';

/** Пауза, которую прерывает signal (тогда — исключение). */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: NodeJS.Timeout;
  return abortable(new Promise<void>((r) => { timer = setTimeout(r, ms); }), signal).finally(() => clearTimeout(timer));
}

/** Не ждать p после отмены: сам запрос уже не остановить, но держать из-за него задание и остановку сервера незачем. */
export function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('отменено'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void p.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Дожидается ответа шлюза (служебные запросы вроде телефон → tgid, поиски второго шага). */
export async function waitDone(gateway: SearchGateway, tok: string, service: 'ruleaks' | 'tgcmnts', first: GatewayAnswer, timeoutMs = 60_000, signal?: AbortSignal): Promise<unknown> {
  let ans = first;
  const until = Date.now() + timeoutMs;
  while (ans.state === 'running' && Date.now() < until) {
    await pause(appConfig.api.pollIntervalMs, signal);
    ans = await abortable(gateway.poll(tok, service, ans.jobId), signal);
  }
  if (ans.state === 'done') return ans.result;
  throw new Error(ans.state === 'failed' ? ans.error : 'Шлюз не ответил вовремя');
}
