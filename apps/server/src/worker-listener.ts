import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { WorkersWg } from '@ft/config';
import { alert, errorLine } from './alerting.ts';
import { appConfig } from './config.ts';
import type { Deps, WorkerRecord } from './ports.ts';
import { closeHttp } from './shutdown.ts';
import type { StepHandler } from './tasks/steps.ts';
import { registerWorkerApi, WORKER_API_PATH } from './worker-api.ts';
import { peerIp, setPeersWriter, WgPeersWriter } from './workers-wg.ts';

// Слушатель API воркеров в туннеле ([workers] transport = wireguard): отдельный Fastify на адресе сайта в wgw
// (x.y.0.1:<wg-api-port>). На публичном адресе маршрутов /worker/ тогда нет. Здесь же — прокси шлюза для воркеров:
// они ходят к шлюзу через сайт, иначе шлюз видел бы их настоящие адреса.
//
//   GET /worker/v1/gw/<путь метода>?<параметры>  →  [api] base-url/<путь метода>?<параметры>
//
// Authorization (токен владельца задания) уходит шлюзу как есть; секрета воркера в этих запросах нет, поэтому
// воркер узнаётся по адресу в туннеле — пускаются только действующие привязки. Пути — только методы шлюза.
// Ни параметры, ни ответы в журнал не пишутся: в них то, что ищут пользователи.

/** Пути методов шлюза, которые воркер может вызывать (поиск, опрос тяжёлых поисков, пределы шлюза). */
const GW_METHOD = /^\/(?:limits|(?:ruleaks|tgcmnts)\/v1\/[a-z0-9_.]{1,80})$/;
const GW_PREFIX = `${WORKER_API_PATH}/gw`;
/** Пока wgw не поднят (адреса нет), слушатель пробует снова. */
const LISTEN_RETRY_MS = 15_000;
/** Сколько помнить «адрес → воркер» для прокси шлюза (отзыв доходит не позже). */
const BY_IP_CACHE_MS = 15_000;

export interface WorkerListener {
  app: FastifyInstance;
  close(): Promise<void>;
}

export function registerGatewayProxy(app: FastifyInstance, deps: Deps, wg: WorkersWg) {
  const cache = new Map<string, { worker: WorkerRecord | null; at: number }>();
  async function workerAt(ip: string) {
    const hit = cache.get(ip);
    if (hit && Date.now() - hit.at < BY_IP_CACHE_MS) return hit.worker;
    const worker = await deps.workers.byTunnelIp(ip);
    if (cache.size > 10_000) cache.clear();
    cache.set(ip, { worker, at: Date.now() });
    return worker;
  }

  app.get(`${GW_PREFIX}/*`, async (req, reply) => {
    const refuse = (status: number, error: string) => reply.code(status).header('Cache-Control', 'no-store').send({ error });
    if (req.headers['sec-fetch-site'] !== undefined || req.headers.origin !== undefined || req.headers.cookie !== undefined) return refuse(403, 'NOT_A_WORKER');
    if (!(await workerAt(peerIp(req.socket.remoteAddress)))) return refuse(401, 'UNAUTHORIZED');
    const url = new URL(req.url, 'http://worker.invalid');
    const path = url.pathname.startsWith(`${GW_PREFIX}/`) ? url.pathname.slice(GW_PREFIX.length) : '';
    if (!GW_METHOD.test(path)) return refuse(404, 'UNKNOWN_METHOD');
    const token = req.headers.authorization;
    if (!token || token.length > 200 || /[\s,]/.test(token)) return refuse(400, 'BAD_TOKEN');
    // Код последовательности: с ним шлюз пропускает следующий запрос токена без интервала.
    const seq = req.headers['sequence-code'];
    if (seq !== undefined && !/^\d{1,10}$/.test(String(seq))) return refuse(400, 'BAD_SEQUENCE_CODE');
    if (!appConfig.api.enabled) return refuse(503, 'NO_GATEWAY');
    const upstream = new URL(appConfig.api.baseUrl + path);
    upstream.search = url.search;
    let res: Response;
    let body: Buffer;
    try {
      res = await fetch(upstream, {
        headers: { Authorization: token, Accept: 'application/json', ...(seq === undefined ? {} : { 'Sequence-Code': String(seq) }) },
        redirect: 'manual',
        signal: AbortSignal.timeout(appConfig.api.timeoutMs + 5_000),
      });
      body = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      const err = e as Error;
      // Путь метода — без параметров.
      req.log.warn(`воркеры: шлюз не ответил на ${path}: ${err.name === 'TimeoutError' ? 'таймаут' : err.message}`);
      // 503, а не 502: на него воркер спрашивает ещё раз, а другой отказ прокси закончил бы тяжёлый поиск.
      return refuse(503, 'GATEWAY_UNREACHABLE');
    }
    return reply.code(res.status).header('Cache-Control', 'no-store')
      .header('Content-Type', res.headers.get('content-type') ?? 'application/json').send(body);
  });
}

/** Поднимает слушатель воркеров в туннеле и писатель файла пиров wgw. */
export function startWorkerListener(deps: Deps, steps: readonly StepHandler[], wg: WorkersWg, logger: FastifyBaseLogger): WorkerListener {
  const log = (m: string) => logger.info(m);
  const app = Fastify({
    bodyLimit: 15 * 1024 * 1024,
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }),
    // В туннеле прокси нет: адрес соединения — адрес воркера, заголовкам не верим.
    trustProxy: false,
  });
  const peers = new WgPeersWriter(deps, wg, log);
  setPeersWriter(peers);
  void peers.start().catch((e: Error) => {
    logger.error(`wgw: файл пиров не записан: ${e.message}`);
    alert('workers:peers', `Файл пиров wgw не записан: ${e.message}`);
  });
  // Как у основного приложения: 5xx маршрутов воркеров — наши ошибки, о них оповещение (ключ — шаблон маршрута).
  app.addHook('onError', async (req, _reply, error) => {
    if ((error.statusCode ?? 500) < 500) return;
    const route = req.routeOptions?.url ?? '?';
    alert(`http:${route}`, `Ошибка маршрута ${route}: ${errorLine(error)}`);
  });
  registerWorkerApi(app, deps, steps, { wg, peers });
  registerGatewayProxy(app, deps, wg);

  let stopped = false;
  let warned = false;
  let retry: NodeJS.Timeout | null = null;
  const listen = async () => {
    retry = null;
    try {
      await app.listen({ host: wg.siteAddress, port: wg.apiPort });
      log(`воркеры: слушатель в туннеле ${wg.siteAddress}:${wg.apiPort}`);
    } catch (e) {
      if (stopped) return;
      const err = e as NodeJS.ErrnoException;
      if (!warned) {
        warned = true;
        const why = err.code === 'EADDRNOTAVAIL' ? `адреса ${wg.siteAddress} нет — интерфейс wgw не поднят?` : err.message;
        logger.warn(`воркеры: слушатель в туннеле не запущен (${why}), повтор каждые ${LISTEN_RETRY_MS / 1000} с`);
        alert('workers:listen', `Слушатель воркеров ${wg.siteAddress}:${wg.apiPort} не запущен: ${why}`);
      }
      retry = setTimeout(() => void listen(), LISTEN_RETRY_MS);
    }
  };
  void listen();

  return {
    app,
    async close() {
      stopped = true;
      if (retry) clearTimeout(retry);
      peers.stop();
      setPeersWriter(null);
      await closeHttp(app);
    },
  };
}
