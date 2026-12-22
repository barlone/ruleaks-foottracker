import { Agent, request, type IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import {
  WORKER_FILES_CAPABILITY, WORKER_FILES_PORT, WORKER_STORE_DIR, isWorkerPath, type ArchiveFormat, type LinkArchive, type WorkerFileEntry,
  type WorkerFileSource, type WorkerFolderView, type WorkerStoreView,
} from '@ft/shared';
import { appConfig } from './config.ts';
import type { ByteRange, Deps, WorkerRecord } from './ports.ts';
import { WORKER_ONLINE_MS } from './tasks/remote.ts';

// Папка файлов воркера (dsStalkerWorker, [storage] dir) — клиент сайта. Воркер ничего не слушает в сети, но у
// привязанного через WireGuard на его адресе в туннеле есть HTTP-сервер файлов (dswg/files.go): только чтение и
// только с адреса сайта в туннеле, поэтому без токена. Сайт ходит туда сам — http://<tunnel_ip>:8091/files/v1/…
// (пакеты идут в интерфейс wgw, пир воркера — его tunnel_ip/32). Возможность files воркер сообщает в hello.
//   • показывать папку и подключать из неё — только владельцу воркера (общий воркер — чужой компьютер);
//   • читать подключённый файл — всем читателям досье, пока воркер того, кто подключил, на связи;
//   • ответы воркера — чужие данные: форма и размеры проверяются, путь воркеру уходит только проверенный;
//   • писать сайт может только в подпапку dsStalker воркера (dswg/store.go) — архивы, сохранённые «На компьютере с
//     воркером», по пути из своих id: dsStalker/<досье>/<ссылка>/<архив>.<pdf|wacz>. Учёта в базе нет: источник
//     правды — сами досье. Запись убрана — файл удаляется сразу, если воркер на связи; не удалось и файлы удалённых
//     досье и ссылок — сверка (reconcileWorkerStore) после hello и раз в 6 часов.
// Пути и содержимое файлов в журнал не пишутся.

/** Код ошибки — message; тексты в apps/web/src/lib/errors.ts. */
export type WorkerFilesCode =
  | 'WORKER_NOT_FOUND' | 'WORKER_OFFLINE' | 'WORKER_FILE_NOT_FOUND' | 'WORKER_NO_DIR' | 'WORKER_FILE_CHANGED'
  | 'WORKER_FILES_BUSY' | 'WORKER_FILES_FAILED' | 'WORKER_PATH_BAD' | 'WORKER_STORE_FULL';

export class WorkerFilesError extends Error {
  constructor(readonly code: WorkerFilesCode, readonly detail = '') {
    super(code);
  }
}

/** Адрес файлов воркера; тесты подменяют на локальный сервер. */
export const workerFilesNet = {
  base: (w: WorkerRecord) => `http://${w.tunnelIp}:${WORKER_FILES_PORT}`,
};

/** Ответ без данных (ожидание хеша большого файла — минуты: воркер читает его целиком). */
const JSON_TIMEOUT_MS = 20_000;
const HASH_TIMEOUT_MS = 10 * 60_000;
/** Тело файла: пауза между кусками дольше этого — обрыв. */
const BODY_IDLE_MS = 60_000;
/** Соединение с воркером: выключенный только что компьютер ещё числится на связи, а система ждала бы его минутами. */
const CONNECT_MS = 8_000;
const MAX_JSON = 4 * 1024 * 1024;

const agent = new Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15_000 });
/** Без повторного использования соединений: повтор после устаревшего соединения и отправка файлов (их не повторить). */
const freshAgent = new Agent({ keepAlive: false, maxSockets: 16 });

/** Запрос ушёл в соединение, которого у воркера уже нет (он перезапускался), и ответа не было. */
class StaleSocket extends Error {}

const isOnline = (w: WorkerRecord) => w.lastSeenAt !== null && Date.now() - new Date(w.lastSeenAt).getTime() < WORKER_ONLINE_MS;
const hasFiles = (w: WorkerRecord) => !!w.tunnelIp && w.capabilities.includes(WORKER_FILES_CAPABILITY);

/** Свои воркеры, папка которых может быть открыта сайту (на связи или нет). */
export async function fileSources(deps: Deps, userId: string): Promise<WorkerFileSource[]> {
  const all = await deps.workers.list(userId, false);
  return all.filter((w) => w.ownerId === userId && hasFiles(w)).map((w) => ({ id: w.id, name: w.name, online: isOnline(w) }));
}

/**
 * Воркер ownerId с папкой файлов, на связи. Чужой, общий, отозванный, без папки — WORKER_NOT_FOUND; не на связи —
 * WORKER_OFFLINE.
 */
export async function fileWorker(deps: Deps, ownerId: string, workerId: string): Promise<WorkerRecord> {
  const w = await deps.workers.get(workerId);
  if (!w || w.ownerId !== ownerId || !hasFiles(w)) throw new WorkerFilesError('WORKER_NOT_FOUND');
  if (!isOnline(w)) throw new WorkerFilesError('WORKER_OFFLINE');
  return w;
}

interface CallOptions {
  range?: ByteRange; signal?: AbortSignal; timeoutMs: number;
  /** PUT: тело потоком (открывается перед самой отправкой) и его длина, заголовки. */
  body?: () => NodeJS.ReadableStream; headers?: Record<string, string | number>;
}

/**
 * Запрос к воркеру. Соединение, оставшееся от прошлого запроса, могло умереть вместе с перезапущенным воркером: такой
 * сбой — не «воркер не на связи», запрос повторяется один раз в новом соединении (все запросы без тела повторять можно).
 */
async function call(w: WorkerRecord, method: 'GET' | 'HEAD' | 'PUT' | 'DELETE', path: string, query: Record<string, string>, o: CallOptions): Promise<IncomingMessage> {
  if (o.body) return callOnce(w, method, path, query, o, freshAgent);
  try {
    return await callOnce(w, method, path, query, o, agent);
  } catch (e) {
    if (!(e instanceof StaleSocket)) throw e;
    return callOnce(w, method, path, query, o, freshAgent);
  }
}

function callOnce(
  w: WorkerRecord, method: 'GET' | 'HEAD' | 'PUT' | 'DELETE', path: string, query: Record<string, string>, o: CallOptions, via: Agent,
): Promise<IncomingMessage> {
  const url = new URL(`${workerFilesNet.base(w)}/files/v1${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return new Promise((resolve, reject) => {
    // Уже отменено: событие abort больше не придёт, запрос не отправлять.
    if (o.signal?.aborted) return reject(new WorkerFilesError('WORKER_FILES_FAILED', 'отменено'));
    const body = o.body?.() as Readable | undefined;
    const req = request(url, {
      method, agent: via, headers: { ...(o.range ? { Range: `bytes=${o.range.start}-${o.range.end}` } : {}), ...o.headers },
    });
    const abort = () => req.destroy(new WorkerFilesError('WORKER_FILES_FAILED', 'отменено'));
    o.signal?.addEventListener('abort', abort, { once: true });
    // setTimeout запроса считает только с установленного соединения — на само соединение свой срок.
    req.once('socket', (socket) => {
      if (!socket.connecting) return;
      const wait = setTimeout(() => req.destroy(new WorkerFilesError('WORKER_OFFLINE', 'нет соединения')), CONNECT_MS);
      const settled = () => clearTimeout(wait);
      socket.once('connect', settled);
      socket.once('close', settled);
    });
    req.setTimeout(o.timeoutMs, () => req.destroy(new WorkerFilesError('WORKER_OFFLINE', 'нет ответа')));
    req.on('error', (e) => {
      o.signal?.removeEventListener('abort', abort);
      if (!(e instanceof WorkerFilesError) && req.reusedSocket) return reject(new StaleSocket(e.message));
      reject(e instanceof WorkerFilesError ? e : new WorkerFilesError('WORKER_OFFLINE', (e as NodeJS.ErrnoException).code ?? 'сеть'));
    });
    req.on('response', (res) => {
      // Отмена действует и на чтение тела: слушатель снимается, когда ответ закрыт.
      res.once('close', () => o.signal?.removeEventListener('abort', abort));
      // Дальше — тело: обрыв по паузе между кусками.
      req.setTimeout(BODY_IDLE_MS, () => req.destroy(new WorkerFilesError('WORKER_OFFLINE', 'тело оборвалось')));
      if (body) {
        // Отказ до конца тела (нет места): дальше его не слать, а соединение после ответа закрыть.
        if (!req.writableFinished) body.unpipe(req);
        body.destroy();
        res.once('end', () => {
          if (!req.writableFinished) req.destroy();
        });
      }
      resolve(res);
    });
    if (!body) return void req.end();
    // Чем бы запрос ни кончился, источник закрывается: иначе открытый файл держал бы место на диске до перезапуска.
    req.once('close', () => body.destroy());
    body.on('error', () => req.destroy(new WorkerFilesError('WORKER_FILES_FAILED', 'источник файла оборвался')));
    body.pipe(req);
  });
}

async function readBody(res: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of res as AsyncIterable<Buffer>) {
    n += c.length;
    if (n > MAX_JSON) {
      res.destroy();
      throw new WorkerFilesError('WORKER_FILES_FAILED', 'слишком длинный ответ');
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Ответ воркера с ошибкой → код. */
async function failure(res: IncomingMessage): Promise<WorkerFilesError> {
  let code = '';
  try {
    code = String((JSON.parse((await readBody(res)).toString('utf8')) as { error?: unknown }).error ?? '');
  } catch {
    res.destroy();
  }
  if (code === 'NOT_FOUND') return new WorkerFilesError('WORKER_FILE_NOT_FOUND');
  if (code === 'BAD_PATH') return new WorkerFilesError('WORKER_PATH_BAD');
  if (code === 'NO_DIR') return new WorkerFilesError('WORKER_NO_DIR');
  if (code === 'BUSY') return new WorkerFilesError('WORKER_FILES_BUSY');
  if (code === 'FULL') return new WorkerFilesError('WORKER_STORE_FULL');
  return new WorkerFilesError('WORKER_FILES_FAILED', `HTTP ${res.statusCode}${code ? ` ${code}` : ''}`);
}

async function getJson(w: WorkerRecord, path: string, query: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const res = await call(w, 'GET', path, query, { timeoutMs, signal });
  if (res.statusCode !== 200) throw await failure(res);
  try {
    const v = JSON.parse((await readBody(res)).toString('utf8')) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch (e) {
    if (e instanceof WorkerFilesError) throw e;
  }
  throw new WorkerFilesError('WORKER_FILES_FAILED', 'ответ не JSON');
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function checkPath(path: string, allowRoot = false) {
  if (!isWorkerPath(path, allowRoot)) throw new WorkerFilesError('WORKER_PATH_BAD');
}

/** Путь в подпапке сайта (в Windows регистр имён не важен). */
export const inWorkerStore = (path: string) => path.toLowerCase().startsWith(`${WORKER_STORE_DIR.toLowerCase()}/`);

/** Содержимое папки path ('' — корень). */
export async function listFolder(w: WorkerRecord, path: string): Promise<WorkerFolderView> {
  checkPath(path, true);
  const v = await getJson(w, '/list', { path }, JSON_TIMEOUT_MS);
  if (!Array.isArray(v.entries)) throw new WorkerFilesError('WORKER_FILES_FAILED', 'список не той формы');
  const entries: WorkerFileEntry[] = [];
  for (const e of v.entries.slice(0, 10_000) as Record<string, unknown>[]) {
    if (!e || typeof e.name !== 'string' || !isWorkerPath(e.name) || typeof e.dir !== 'boolean' || !isCount(e.size) || !isCount(e.mtime)) continue;
    // Подпапка сайта — не для подключения (startWorkerAttach).
    if (!path && inWorkerStore(`${e.name}/`)) continue;
    entries.push({ name: e.name, dir: e.dir, size: e.size, mtime: e.mtime });
  }
  return { path, entries, truncated: v.truncated === true };
}

export interface WorkerFileStat {
  path: string;
  size: number;
  mtime: number;
  sha256: string | null;
}

/** Размер и время изменения файла; hash — ещё и sha256 (воркер читает файл, если не помнит хеш). */
export async function statFile(w: WorkerRecord, path: string, hash: boolean, signal?: AbortSignal): Promise<WorkerFileStat> {
  checkPath(path);
  const v = await getJson(w, '/stat', { path, ...(hash ? { hash: '1' } : {}) }, hash ? HASH_TIMEOUT_MS : JSON_TIMEOUT_MS, signal);
  const sha = typeof v.sha256 === 'string' && /^[0-9a-f]{64}$/.test(v.sha256) ? v.sha256 : null;
  if (!isCount(v.size) || !isCount(v.mtime) || (hash && !sha)) throw new WorkerFilesError('WORKER_FILES_FAILED', 'stat не той формы');
  return { path, size: v.size, mtime: v.mtime, sha256: sha };
}

/** Где в папке файл такого размера и sha256 (его переложили); нет — null. */
export async function findFile(w: WorkerRecord, size: number, sha256: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const v = await getJson(w, '/find', { size: String(size), sha256 }, HASH_TIMEOUT_MS, signal);
    return typeof v.path === 'string' && isWorkerPath(v.path) ? v.path : null;
  } catch (e) {
    if (e instanceof WorkerFilesError && e.code === 'WORKER_FILE_NOT_FOUND') return null;
    throw e;
  }
}

/**
 * Файл (или кусок range) потоком. Воркер должен ответить ровно тем, что просили, при размере файла size: иначе
 * WORKER_FILE_CHANGED (файл заменили).
 */
export async function openWorkerFile(w: WorkerRecord, path: string, size: number, range?: ByteRange, signal?: AbortSignal): Promise<NodeJS.ReadableStream> {
  checkPath(path);
  const res = await call(w, 'GET', '/raw', { path }, { range, signal, timeoutMs: JSON_TIMEOUT_MS });
  if (res.statusCode !== 200 && res.statusCode !== 206) throw await failure(res);
  const total = res.statusCode === 206 ? Number(/\/(\d+)$/.exec(res.headers['content-range'] ?? '')?.[1]) : Number(res.headers['content-length']);
  const want = range ? range.end - range.start + 1 : size;
  const partial = range && !(range.start === 0 && range.end === size - 1);
  const ok = total === size
    && (res.statusCode === 206
      ? res.headers['content-range'] === `bytes ${range?.start}-${range?.end}/${size}` && Number(res.headers['content-length']) === want
      : !partial);
  if (!ok) {
    res.destroy();
    throw new WorkerFilesError('WORKER_FILE_CHANGED');
  }
  return res;
}

// ---------- Подключённый файл записи (archive/recordFile.ts) ----------

/** Проверенное «файл записи сейчас здесь» помнится столько, чтобы плеер не спрашивал хеш на каждый кусок. */
const VERIFIED_MS = 30_000;
const verified = new Map<string, { path: string; at: number }>();

/**
 * Где сейчас файл записи в папке воркера owner: по записанному пути, а если там другого размера или хеша — поиском
 * (файл переложили в другую подпапку). Не нашёлся — WORKER_FILE_NOT_FOUND, на месте другой файл — WORKER_FILE_CHANGED.
 */
export async function locateRecordFile(deps: Deps, owner: string, f: { workerId: string; workerPath: string; size: number; sha256: string }): Promise<{ worker: WorkerRecord; path: string }> {
  const worker = await fileWorker(deps, owner, f.workerId);
  const key = `${f.workerId}\0${f.workerPath}\0${f.sha256}`;
  const hit = verified.get(key);
  if (hit && Date.now() - hit.at < VERIFIED_MS) return { worker, path: hit.path };
  // Плеер шлёт десятки запросов Range разом: проверка одного файла — одна на всех, иначе воркер считал бы хеш
  // многогигабайтного файла столько раз, сколько пришло запросов.
  let checking = locating.get(key);
  if (!checking) {
    checking = locate(worker, key, hit?.path, f).finally(() => locating.delete(key));
    locating.set(key, checking);
  }
  return { worker, path: await checking };
}

const locating = new Map<string, Promise<string>>();

async function locate(worker: WorkerRecord, key: string, known: string | undefined, f: { workerPath: string; size: number; sha256: string }): Promise<string> {
  let changed = false;
  for (const path of new Set([known, f.workerPath].filter((p): p is string => !!p))) {
    try {
      const st = await statFile(worker, path, true);
      if (st.size === f.size && st.sha256 === f.sha256) {
        remember(key, path);
        return path;
      }
      changed = true;
    } catch (e) {
      if (!(e instanceof WorkerFilesError) || e.code !== 'WORKER_FILE_NOT_FOUND') throw e;
    }
  }
  const moved = await findFile(worker, f.size, f.sha256);
  if (!moved) throw new WorkerFilesError(changed ? 'WORKER_FILE_CHANGED' : 'WORKER_FILE_NOT_FOUND');
  remember(key, moved);
  return moved;
}

function remember(key: string, path: string) {
  const now = Date.now();
  if (verified.size > 1000) for (const [k, v] of verified) if (now - v.at > VERIFIED_MS) verified.delete(k);
  verified.set(key, { path, at: now });
}

/** Тесты: забыть проверенные пути. */
export function forgetVerifiedWorkerFiles() {
  verified.clear();
}

// ---------- Архивы, сохранённые сайтом в папку воркера (dsStalker/) ----------

const STORE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Файл подпапки сайта: dsStalker/<досье>/<ссылка>/<архив>.<pdf|wacz>. */
const STORE_PATH = new RegExp(`^${WORKER_STORE_DIR}/([A-Za-z0-9_-]{1,64})/([A-Za-z0-9_-]{1,64})/([A-Za-z0-9_-]{1,64})\\.(pdf|wacz)$`);
/** Пауза записи: тело идёт, пока сервер отдаёт файл; ответ — сразу после него (sha256 воркер считает по ходу). */
const PUT_IDLE_MS = 60_000;

/** Путь файла архива в подпапке сайта у воркера (для raw и записи). */
export function workerStorePath(p: { dossierId: string; itemId: string; archiveId: string }, format: ArchiveFormat): string {
  if (![p.dossierId, p.itemId, p.archiveId].every((id) => STORE_ID.test(id))) throw new WorkerFilesError('WORKER_PATH_BAD');
  return `${WORKER_STORE_DIR}/${p.dossierId}/${p.itemId}/${p.archiveId}.${format}`;
}

/** Сохраняемые сейчас файлы, о которых в досье ещё нет записи: сверка их не трогает, что бы ни показывали часы воркера. */
const unrecorded = new Set<string>();

/** Файлы path… сохраняются; ответ вызвать, когда записаны в досье или убраны. */
export function holdWorkerPaths(paths: readonly string[]): () => void {
  for (const p of paths) unrecorded.add(p);
  return () => {
    for (const p of paths) unrecorded.delete(p);
  };
}

/** Записать файл в подпапку сайта у воркера: воркер сверяет размер и sha256. Нет места — WORKER_STORE_FULL. */
export async function putWorkerFile(w: WorkerRecord, path: string, f: { size: number; sha256: string; open: () => NodeJS.ReadableStream }, signal?: AbortSignal): Promise<void> {
  if (!STORE_PATH.test(path)) throw new WorkerFilesError('WORKER_PATH_BAD');
  const res = await call(w, 'PUT', '/store', { path: path.slice(WORKER_STORE_DIR.length + 1) }, {
    signal, timeoutMs: PUT_IDLE_MS, body: () => f.open(), headers: { 'Content-Length': f.size, 'X-Sha256': f.sha256 },
  });
  if (res.statusCode !== 200) throw await failure(res);
  res.resume();
}

/** Удалить файл подпапки сайта (нет его — тоже успех). */
export async function deleteWorkerFile(w: WorkerRecord, path: string): Promise<void> {
  if (!STORE_PATH.test(path)) throw new WorkerFilesError('WORKER_PATH_BAD');
  const res = await call(w, 'DELETE', '/store', { path: path.slice(WORKER_STORE_DIR.length + 1) }, { timeoutMs: JSON_TIMEOUT_MS });
  if (res.statusCode !== 200) throw await failure(res);
  res.resume();
}

/** Подпапка сайта у воркера: файлы (путь, размер, время), занято, предел, свободно на диске. */
export async function listWorkerStore(w: WorkerRecord): Promise<WorkerStoreView & { files: Array<{ path: string; size: number; mtime: number }>; truncated: boolean }> {
  const v = await getJson(w, '/store', {}, JSON_TIMEOUT_MS);
  if (!Array.isArray(v.files) || !isCount(v.used) || !isCount(v.limit)) throw new WorkerFilesError('WORKER_FILES_FAILED', 'список подпапки не той формы');
  const files = (v.files as Record<string, unknown>[]).flatMap((f) => (
    f && typeof f.path === 'string' && STORE_PATH.test(f.path) && isCount(f.size) && isCount(f.mtime) ? [{ path: f.path, size: f.size, mtime: f.mtime }] : []));
  return { files, used: v.used, limit: v.limit, free: isCount(v.free) ? v.free : null, truncated: v.truncated === true };
}

/** Файлы записи, сохранённые сайтом у воркера: [воркер, путь]. */
const savedOf = (a: LinkArchive) => a.files.flatMap((f) => (f.workerSaved && f.workerId && f.workerPath ? [{ workerId: f.workerId, path: f.workerPath }] : []));

/**
 * Записи убраны из досье (удалены, вытеснены): их файлы у воркера удаляются сразу, если воркер того, кто снял, на
 * связи. Не вышло — останутся до сверки (reconcileWorkerStore). Не бросает.
 */
export async function dropWorkerSaved(deps: Deps, records: LinkArchive[]): Promise<void> {
  // Воркер не ответил — остальные его файлы не пробовать: каждый ждал бы того же срока.
  const offline = new Set<string>();
  for (const a of records) {
    for (const f of savedOf(a)) {
      if (offline.has(f.workerId)) continue;
      try {
        await deleteWorkerFile(await fileWorker(deps, a.by, f.workerId), f.path);
      } catch (e) {
        if (e instanceof WorkerFilesError && e.code === 'WORKER_OFFLINE') offline.add(f.workerId);
        console.warn(`worker-files: файл архива ${a.id} у воркера не удалён (${(e as Error).message}) — уберёт сверка`);
      }
    }
  }
}

/** Файл без записи в досье моложе этого не трогается: архив мог быть ещё на пути в досье. */
const ORPHAN_AGE_MS = 60 * 60_000;
const RECONCILE_EVERY_MS = 6 * 3600_000;
/** Воркеры с папкой, приходившие с hello в этом процессе, и когда сверены. */
const reconciled = new Map<string, number>();

/**
 * Сверка подпапки сайта у воркера с досье: файл, на который не ссылается ни одна запись (досье или ссылку удалили,
 * удаление сразу не удалось), старше часа — удаляется. Только с базой проекта: в памяти досье пропадают с
 * перезапуском, и сверка удалила бы живые архивы. Ответ — сколько удалено.
 */
export async function reconcileWorkerStore(deps: Deps, w: WorkerRecord): Promise<number> {
  if (!appConfig.projectDb.enabled && !reconcileInMemory) return 0;
  const store = await listWorkerStore(w);
  const now = Date.now();
  const byDossier = new Map<string, Array<{ path: string }>>();
  for (const f of store.files) {
    if (now - f.mtime < ORPHAN_AGE_MS || unrecorded.has(f.path)) continue;
    const dossierId = STORE_PATH.exec(f.path)![1]!;
    const list = byDossier.get(dossierId);
    if (list) list.push(f);
    else byDossier.set(dossierId, [f]);
  }
  let dropped = 0;
  for (const [dossierId, files] of byDossier) {
    // Ошибка чтения досье — не «досье нет»: файлы остаются до следующей сверки.
    const d = await deps.dossiers.get(dossierId);
    // Только по пути: после новой привязки id воркера другой, а папка — та же, с теми же архивами.
    const used = new Set<string>();
    for (const i of d?.items ?? []) {
      if (i.type !== 'link') continue;
      for (const a of i.archives ?? []) for (const f of a.files) if (f.workerPath) used.add(f.workerPath);
    }
    for (const f of files) {
      if (used.has(f.path)) continue;
      await deleteWorkerFile(w, f.path);
      dropped++;
    }
  }
  return dropped;
}

/** Тесты: сверять и без базы проекта. */
let reconcileInMemory = false;
export function reconcileWithoutDb(on: boolean) {
  reconcileInMemory = on;
}

/** hello воркера с папкой: сверка через 30 с (туннель уже поднят), не чаще раза в RECONCILE_EVERY_MS. */
export function noteFilesWorker(deps: Deps, workerId: string) {
  const last = reconciled.get(workerId);
  if (last !== undefined && Date.now() - last < RECONCILE_EVERY_MS) return;
  reconciled.set(workerId, Date.now());
  setTimeout(() => void reconcileOne(deps, workerId), 30_000).unref();
  ensureTimer(deps);
}

async function reconcileOne(deps: Deps, workerId: string) {
  try {
    const w = await deps.workers.get(workerId);
    if (!w || !hasFiles(w) || !isOnline(w)) return;
    reconciled.set(workerId, Date.now());
    const n = await reconcileWorkerStore(deps, w);
    if (n) console.info(`worker-files: у воркера «${w.name}» удалено архивов без записи в досье: ${n}`);
  } catch (e) {
    console.warn(`worker-files: сверка архивов у воркера ${workerId} не прошла: ${(e as Error).message}`);
  }
}

let timer: NodeJS.Timeout | null = null;
function ensureTimer(deps: Deps) {
  if (timer) return;
  timer = setInterval(() => {
    for (const [id, at] of reconciled) if (Date.now() - at >= RECONCILE_EVERY_MS) void reconcileOne(deps, id);
  }, 3600_000);
  timer.unref();
}
