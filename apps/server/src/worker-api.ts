import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { WorkersWg } from '@ft/config';
import { WORKER_FILES_CAPABILITY, isUuid, newId } from '@ft/shared';
import { appConfig } from './config.ts';
import { Conflict, type Deps, type WorkerRecord } from './ports.ts';
import { RemoteTasks } from './tasks/remote.ts';
import type { StepHandler } from './tasks/steps.ts';
import { noteFilesWorker } from './worker-files.ts';
import { isEntryIp, isWgPublicKey, peerIp, randomWorkerIp, WORKER_MTU, type WgPeersWriter } from './workers-wg.ts';

// Протокол внешних воркеров длительных заданий — службы dsStalkerWorker (D:\PyProjs\dsStalkerWorker). Воркер ничего
// не слушает: сам ходит сюда, поэтому работает за NAT и на компьютере пользователя. Все запросы — POST с JSON:
//   pair                 { code, name, platform, version } → { workerId, secret, name, shared } — привязка по
//                        одноразовому коду, который пользователь получил на сайте (workers.pair);
//   hello                { version, platform, capabilities, slots } → { name, shared, beatMs } — воркер сообщает о себе;
//   claim                { boot, free } → { jobs: [{ taskId, capability, context, unit: { seq, total?, work } }] } — длинный
//                        опрос: ждёт задания до ~25 с; total — сколько шагов в задании (для процента в окне воркера);
//   tasks/<id>/result    { boot, seq, result } → { state: continue | done | cancel | lost, unit? } — результат шага,
//                        в ответ — следующий шаг;
//   tasks/<id>/beat      { boot } → { state } — продление аренды, пока шаг исполняется (и весть об отмене);
//   release              { boot } → { ok } — штатная остановка: задания воркера возвращаются в очередь.
// Кроме pair, запрос несёт Authorization: Bearer <id воркера>.<секрет>; в базе — только sha256 секрета. boot —
// случайная строка запуска процесса воркера: задания прошлого запуска ему уже не принадлежат.
//
// [workers] transport = wireguard: маршруты — не на публичном адресе, а на слушателе в туннеле wgw
// (worker-listener.ts; адреса и ключи — workers-wg.ts). Отличия:
//   pair   { name, platform, version, wgPublicKey } → { workerId, secret, name, shared, tunnel: { address, mtu },
//          relays } — без кода: запрос приходит с адреса ключа входа из приглашения (x.y.255.N), и это само
//          подтверждает приглашение. Воркер затем поднимает туннель со своим ключом и адресом address;
//   hello  → ещё relays: список ретрансляторов меняется без повторной привязки;
//   остальные запросы принимаются только с адреса воркера в туннеле (tunnel_ip): украденный секрет без ключа
//   WireGuard бесполезен. Воркеру, привязанному через туннель, по https отказывают (и наоборот).
// Формы work / result по видам работы — tasks/gatewayWork.ts. Менять протокол — только вместе с воркером (новое —
// необязательными полями или под /worker/v2).

export const WORKER_API_PATH = '/worker/v1';

/** Как часто воркер продлевает аренду задания (аренда — LEASE_MS, минута). */
const BEAT_MS = 20_000;
/** Отметка «на связи» пишется в базу не чаще этого (воркер обращается каждые секунды). */
const SEEN_EVERY_MS = 15_000;

/** Предел тела с результатом шага: ответы шлюза по всем поискам строки списка бывают больше общего предела сервера. */
const RESULT_BODY_LIMIT = 64 * 1024 * 1024;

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
const PairWgBody = Info.extend({
  name: z.string().trim().min(1).max(64),
  wgPublicKey: z.string().refine(isWgPublicKey),
  /** Код привязки из приглашения (Invite.c). */
  inviteCode: z.string().min(16).max(128),
});
const ClaimBody = z.object({ boot: Boot, free: z.number().int().min(0).max(64) });
const ResultBody = z.object({ boot: Boot, seq: z.number().int().min(0), result: z.unknown() });
const BootBody = z.object({ boot: Boot });

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** Туннель воркеров: маршруты на слушателе в wgw. */
export interface WorkerTunnel {
  wg: WorkersWg;
  peers: Pick<WgPeersWriter, 'sync' | 'linger'>;
}

/** Сколько раз искать свободный адрес воркера в туннеле (их 64 тысячи — повтор почти не нужен). */
const TUNNEL_IP_TRIES = 8;
/** Пир ключа входа убирается не сразу после ответа на pair: ответ идёт по туннелю этого ключа. */
const ENTRY_LINGER_MS = 2_000;
/** Крайний срок пира ключа входа после гашения приглашения, если ответ так и не ушёл. */
const ENTRY_HOLD_MS = 30_000;

export function registerWorkerApi(app: FastifyInstance, deps: Deps, steps: readonly StepHandler[], tunnel: WorkerTunnel | null = null) {
  if (!appConfig.workers.enabled) return;
  const log = (m: string) => app.log.info(m);
  const remote = new RemoteTasks(deps, steps, log);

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
    // Через туннель — только с адреса этого воркера (его подтверждает ключ WireGuard); по https — только без туннеля.
    if (tunnel ? found.tunnelIp !== peerIp(req.socket.remoteAddress) : found.tunnelIp !== null) {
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
    if (tunnel) return pairTunnel(req, reply, tunnel);
    const b = body(PairBody, req, reply);
    if (!b) return;
    const attempt = await deps.authGuard.reserve('pair', req.ip);
    if (!attempt) return refuse(reply, 429, 'TOO_MANY_ATTEMPTS');
    const pairing = await deps.pairings.consume(b.code);
    if (!pairing) {
      req.log.warn(`воркер: привязка с ${req.ip} отклонена — код не найден или истёк`);
      return refuse(reply, 403, 'BAD_CODE');
    }
    await deps.authGuard.release('pair', attempt);
    const secret = randomBytes(32).toString('base64url');
    const worker = await deps.workers.create({
      id: newId(), ownerId: pairing.ownerId, name: b.name, secretHash: sha256(secret).toString('hex'), createdBy: pairing.createdBy,
    });
    await deps.workers.seen(worker.id, { capabilities: [], slots: 1, version: b.version, platform: b.platform });
    log(`воркер «${worker.name}» (${worker.id}) привязан: ${worker.ownerId ? `личный, владелец ${worker.ownerId}` : 'общий'}, ${b.platform}, версия ${b.version}`);
    return reply.header('Cache-Control', 'no-store').send({ workerId: worker.id, secret, name: worker.name, shared: worker.ownerId === null });
  });

  /** Привязка через туннель: приглашение подтверждает адрес ключа входа, с которого пришёл запрос. */
  async function pairTunnel(req: FastifyRequest, reply: FastifyReply, t: WorkerTunnel) {
    const ip = peerIp(req.socket.remoteAddress);
    if (!isEntryIp(t.wg, ip)) return refuse(reply, 403, 'NOT_AN_INVITE');
    const b = body(PairWgBody, req, reply);
    if (!b) return;
    const pairing = await deps.pairings.consumeEntry(ip, b.inviteCode);
    if (!pairing) {
      req.log.warn(`воркер: привязка с ключа входа ${ip} отклонена — приглашение не найдено, истекло или код привязки не тот`);
      return refuse(reply, 403, 'BAD_INVITE');
    }
    // Ответ пойдёт по туннелю ключа входа: его пир остаётся в файле, пока ответ не ушёл (см. linger).
    const release = t.peers.linger({ publicKey: pairing.entryKey, ip }, ENTRY_HOLD_MS);
    const secret = randomBytes(32).toString('base64url');
    let worker: WorkerRecord | null = null;
    for (let i = 0; !worker && i < TUNNEL_IP_TRIES; i++) {
      try {
        worker = await deps.workers.create({
          id: newId(), ownerId: pairing.ownerId, name: b.name, secretHash: sha256(secret).toString('hex'), createdBy: pairing.createdBy,
          wgPublicKey: b.wgPublicKey, tunnelIp: randomWorkerIp(t.wg),
        });
      } catch (e) {
        if (e instanceof Conflict && e.message === 'WG_KEY') return refuse(reply, 409, 'WG_KEY_IN_USE');
        if (!(e instanceof Conflict)) throw e;
      }
    }
    if (!worker) throw new Error('нет свободного адреса воркера в туннеле');
    await deps.workers.seen(worker.id, { capabilities: [], slots: 1, version: b.version, platform: b.platform });
    log(`воркер «${worker.name}» (${worker.id}) привязан через туннель, адрес ${worker.tunnelIp}: ${worker.ownerId ? `личный, владелец ${worker.ownerId}` : 'общий'}, ${b.platform}, версия ${b.version}`);
    // Пир воркера добавляется, пир ключа входа убирается — после ответа: он идёт по туннелю ключа входа.
    reply.raw.once('finish', () => setTimeout(() => {
      release();
      void t.peers.sync().catch((e: Error) => app.log.error(`wgw: файл пиров не записан: ${e.message}`));
    }, ENTRY_LINGER_MS));
    return reply.header('Cache-Control', 'no-store').send({
      workerId: worker.id, secret, name: worker.name, shared: worker.ownerId === null,
      tunnel: { address: worker.tunnelIp, mtu: WORKER_MTU }, relays: t.wg.relays,
    });
  }

  app.post(`${WORKER_API_PATH}/hello`, async (req, reply) => {
    const worker = await workerOf(req, reply);
    const b = worker && body(HelloBody, req, reply);
    if (!worker || !b) return;
    await deps.workers.seen(worker.id, { capabilities: b.capabilities, slots: b.slots, version: b.version, platform: b.platform });
    seenAt.set(worker.id, Date.now());
    // Папка файлов: сверка архивов, сохранённых сайтом у воркера, с досье (worker-files.ts).
    if (tunnel && b.capabilities.includes(WORKER_FILES_CAPABILITY)) noteFilesWorker(deps, worker.id);
    log(`воркер «${worker.name}» на связи: ${b.platform}, версия ${b.version}, слотов ${b.slots}, умеет: ${b.capabilities.join(', ') || '—'}`);
    return { name: worker.name, shared: worker.ownerId === null, beatMs: BEAT_MS, ...(tunnel ? { relays: tunnel.wg.relays } : {}) };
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

  // Тело тут большое, поэтому привязка проверяется до его чтения.
  const resultFrom = new WeakMap<FastifyRequest, WorkerRecord>();
  app.post<{ Params: { id: string } }>(`${WORKER_API_PATH}/tasks/:id/result`, {
    bodyLimit: RESULT_BODY_LIMIT,
    onRequest: async (req, reply) => {
      const worker = await workerOf(req, reply);
      if (!worker) return reply;
      resultFrom.set(req, worker);
    },
  }, async (req, reply) => {
    const worker = resultFrom.get(req);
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

  log(`воркеры: маршруты ${WORKER_API_PATH}${tunnel ? ` в туннеле (${tunnel.wg.siteAddress}:${tunnel.wg.apiPort})` : ''}, шлюз для них — ${appConfig.workers.gatewayUrl}`);
}
