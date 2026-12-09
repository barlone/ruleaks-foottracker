import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isUuid, newId } from '@ft/shared';
import { workerPairings } from './adapters/worker-pairings.ts';
import { appConfig } from './config.ts';
import type { Deps, WorkerRecord } from './ports.ts';
import { RemoteTasks } from './tasks/remote.ts';
import type { StepHandler } from './tasks/steps.ts';

// Протокол внешних воркеров длительных заданий — службы dsStalkerWorker (D:\PyProjs\dsStalkerWorker). Воркер ничего
// не слушает: сам ходит сюда, поэтому работает за NAT и на компьютере пользователя. Все запросы — POST с JSON:
//   pair                 { code, name, platform, version } → { workerId, secret, name, shared } — привязка по
//                        одноразовому коду, который пользователь получил на сайте (workers.pair);
//   hello                { version, platform, capabilities, slots } → { name, shared, beatMs } — воркер сообщает о себе;
//   claim                { boot, free } → { jobs: [{ taskId, capability, context, unit: { seq, work } }] } — длинный
//                        опрос: ждёт задания до ~25 с;
//   tasks/<id>/result    { boot, seq, result } → { state: continue | done | cancel | lost, unit? } — результат шага,
//                        в ответ — следующий шаг;
//   tasks/<id>/beat      { boot } → { state } — продление аренды, пока шаг исполняется (и весть об отмене);
//   release              { boot } → { ok } — штатная остановка: задания воркера возвращаются в очередь.
// Кроме pair, запрос несёт Authorization: Bearer <id воркера>.<секрет>; в базе — только sha256 секрета. boot —
// случайная строка запуска процесса воркера: задания прошлого запуска ему уже не принадлежат.
// Формы work / result по видам работы — tasks/gatewayWork.ts. Менять протокол — только вместе с воркером (новое —
// необязательными полями или под /worker/v2).

export const WORKER_API_PATH = '/worker/v1';

/** Как часто воркер продлевает аренду задания (аренда — LEASE_MS, минута). */
const BEAT_MS = 20_000;
/** Отметка «на связи» пишется в базу не чаще этого (воркер обращается каждые секунды). */
const SEEN_EVERY_MS = 15_000;
/** Неудачные привязки: с одного адреса и всего по серверу — в минуту. Код — 59 бит, подбор не светит и так. */
const PAIR_FAILS_PER_IP = 5;
const PAIR_FAILS_TOTAL = 30;

const Boot = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const Info = z.object({
  version: z.string().trim().min(1).max(40),
  platform: z.string().trim().min(1).max(120),
});
const PairBody = Info.extend({
  code: z.string().min(8).max(40),
  name: z.string().trim().min(1).max(64),
});
const HelloBody = Info.extend({
  capabilities: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)).max(32),
  slots: z.number().int().min(1).max(64),
});
const ClaimBody = z.object({ boot: Boot, free: z.number().int().min(0).max(64) });
const ResultBody = z.object({ boot: Boot, seq: z.number().int().min(0), result: z.unknown() });
const BootBody = z.object({ boot: Boot });

const sha256 = (s: string) => createHash('sha256').update(s).digest();

export function registerWorkerApi(app: FastifyInstance, deps: Deps, steps: readonly StepHandler[]) {
  if (!appConfig.workers.enabled) return;
  const log = (m: string) => app.log.info(m);
  const remote = new RemoteTasks(deps, steps, log);

  // Неудачные привязки за последнюю минуту: адрес → число; '' — по всему серверу.
  let pairFails = new Map<string, number>();
  setInterval(() => (pairFails = new Map()), 60_000).unref();
  const seenAt = new Map<string, number>();

  const refuse = (reply: FastifyReply, status: number, error: string) =>
    reply.code(status).header('Cache-Control', 'no-store').send({ error });

  /** Запрос воркера — не из браузера: у страницы секрета воркера нет, а код привязки вводят в службе, а не в форме. */
  const fromBrowser = (req: FastifyRequest) =>
    req.headers['sec-fetch-site'] !== undefined || req.headers.origin !== undefined || req.headers.cookie !== undefined;

  /** Воркер по заголовку Authorization; null — ответ с отказом уже отправлен. */
  async function workerOf(req: FastifyRequest, reply: FastifyReply): Promise<WorkerRecord | null> {
    if (fromBrowser(req)) {
      void refuse(reply, 403, 'NOT_A_WORKER');
      return null;
    }
    const m = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization ?? '');
    const found = m ? await deps.workers.auth(m[1]!) : null;
    // Сравнение — хэшей и за постоянное время: по времени ответа секрет не подобрать.
    if (!m || !found || !timingSafeEqual(sha256(m[2]!), Buffer.from(found.secretHash, 'hex'))) {
      void refuse(reply, 401, 'UNAUTHORIZED');
      return null;
    }
    const { secretHash: _hash, ...worker } = found;
    const now = Date.now();
    if (now - (seenAt.get(worker.id) ?? 0) > SEEN_EVERY_MS) {
      seenAt.set(worker.id, now);
      await deps.workers.seen(worker.id);
    }
    return worker;
  }

  function body<T>(schema: z.ZodType<T>, req: FastifyRequest, reply: FastifyReply): T | null {
    const r = schema.safeParse(req.body);
    if (r.success) return r.data;
    void refuse(reply, 400, 'BAD_REQUEST');
    return null;
  }

  app.post(`${WORKER_API_PATH}/pair`, async (req, reply) => {
    if (fromBrowser(req)) return refuse(reply, 403, 'NOT_A_WORKER');
    if ((pairFails.get(req.ip) ?? 0) >= PAIR_FAILS_PER_IP || (pairFails.get('') ?? 0) >= PAIR_FAILS_TOTAL) {
      return refuse(reply, 429, 'TOO_MANY_ATTEMPTS');
    }
    const b = body(PairBody, req, reply);
    if (!b) return;
    const pairing = workerPairings.consume(b.code);
    if (!pairing) {
      for (const k of [req.ip, '']) pairFails.set(k, (pairFails.get(k) ?? 0) + 1);
      req.log.warn(`воркер: привязка с ${req.ip} отклонена — код не найден или истёк`);
      return refuse(reply, 403, 'BAD_CODE');
    }
    const secret = randomBytes(32).toString('base64url');
    const worker = await deps.workers.create({
      id: newId(), ownerId: pairing.ownerId, name: b.name, secretHash: sha256(secret).toString('hex'), createdBy: pairing.createdBy,
    });
    await deps.workers.seen(worker.id, { capabilities: [], slots: 1, version: b.version, platform: b.platform });
    log(`воркер «${worker.name}» (${worker.id}) привязан: ${worker.ownerId ? `личный, владелец ${worker.ownerId}` : 'общий'}, ${b.platform}, версия ${b.version}`);
    return reply.header('Cache-Control', 'no-store').send({ workerId: worker.id, secret, name: worker.name, shared: worker.ownerId === null });
  });

  app.post(`${WORKER_API_PATH}/hello`, async (req, reply) => {
    const worker = await workerOf(req, reply);
    const b = worker && body(HelloBody, req, reply);
    if (!worker || !b) return;
    await deps.workers.seen(worker.id, { capabilities: b.capabilities, slots: b.slots, version: b.version, platform: b.platform });
    seenAt.set(worker.id, Date.now());
    log(`воркер «${worker.name}» на связи: ${b.platform}, версия ${b.version}, слотов ${b.slots}, умеет: ${b.capabilities.join(', ') || '—'}`);
    return { name: worker.name, shared: worker.ownerId === null, beatMs: BEAT_MS };
  });

  app.post(`${WORKER_API_PATH}/claim`, async (req, reply) => {
    const worker = await workerOf(req, reply);
    const b = worker && body(ClaimBody, req, reply);
    if (!worker || !b) return;
    // Воркер оборвал соединение (остановлен) — ждать задание для него больше незачем.
    let gone = false;
    reply.raw.on('close', () => (gone = !reply.raw.writableEnded));
    const jobs = await remote.claim(worker, b.boot, Math.min(b.free, worker.slots), () => gone);
    // Ждали долго — отметка «на связи» могла устареть.
    seenAt.set(worker.id, Date.now());
    await deps.workers.seen(worker.id);
    return reply.header('Cache-Control', 'no-store').send({ jobs });
  });

  app.post<{ Params: { id: string } }>(`${WORKER_API_PATH}/tasks/:id/result`, async (req, reply) => {
    const worker = await workerOf(req, reply);
    const b = worker && body(ResultBody, req, reply);
    if (!worker || !b) return;
    // Не uuid — такого задания нет (база на таком id ответила бы ошибкой, а не «не найдено»).
    if (!isUuid(req.params.id)) return { state: 'lost' };
    return remote.result(worker, b.boot, req.params.id, b.seq, b.result);
  });

  app.post<{ Params: { id: string } }>(`${WORKER_API_PATH}/tasks/:id/beat`, async (req, reply) => {
    const worker = await workerOf(req, reply);
    const b = worker && body(BootBody, req, reply);
    if (!worker || !b) return;
    if (!isUuid(req.params.id)) return { state: 'lost' };
    return remote.beat(worker, b.boot, req.params.id);
  });

  app.post(`${WORKER_API_PATH}/release`, async (req, reply) => {
    const worker = await workerOf(req, reply);
    const b = worker && body(BootBody, req, reply);
    if (!worker || !b) return;
    await remote.release(worker, b.boot);
    return { ok: true };
  });

  log(`воркеры: маршруты ${WORKER_API_PATH}, шлюз для них — ${appConfig.workers.gatewayUrl}`);
}
