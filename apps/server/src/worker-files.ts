import { Agent, request, type IncomingMessage } from 'node:http';
import {
  WORKER_FILES_CAPABILITY, WORKER_FILES_PORT, isWorkerPath, type WorkerFileEntry, type WorkerFileSource, type WorkerFolderView,
} from '@ft/shared';
import type { ByteRange, Deps, WorkerRecord } from './ports.ts';
import { WORKER_ONLINE_MS } from './tasks/remote.ts';

// Папка файлов воркера (dsStalkerWorker, [storage] dir) — клиент сайта. Воркер ничего не слушает в сети, но у
// привязанного через WireGuard на его адресе в туннеле есть HTTP-сервер файлов (dswg/files.go): только чтение и
// только с адреса сайта в туннеле, поэтому без токена. Сайт ходит туда сам — http://<tunnel_ip>:8091/files/v1/…
// (пакеты идут в интерфейс wgw, пир воркера — его tunnel_ip/32). Возможность files воркер сообщает в hello.
//   • показывать папку и подключать из неё — только владельцу воркера (общий воркер — чужой компьютер);
//   • читать подключённый файл — всем читателям досье, пока воркер того, кто подключил, на связи;
//   • ответы воркера — чужие данные: форма и размеры проверяются, путь воркеру уходит только проверенный.
// Пути и содержимое файлов в журнал не пишутся.

/** Код ошибки — message; тексты в apps/web/src/lib/errors.ts. */
export type WorkerFilesCode =
  | 'WORKER_NOT_FOUND' | 'WORKER_OFFLINE' | 'WORKER_FILE_NOT_FOUND' | 'WORKER_NO_DIR' | 'WORKER_FILE_CHANGED'
  | 'WORKER_FILES_BUSY' | 'WORKER_FILES_FAILED' | 'WORKER_PATH_BAD';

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
const MAX_JSON = 4 * 1024 * 1024;

const agent = new Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15_000 });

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

function call(w: WorkerRecord, method: 'GET' | 'HEAD', path: string, query: Record<string, string>, o: {
  range?: ByteRange; signal?: AbortSignal; timeoutMs: number;
}): Promise<IncomingMessage> {
  const url = new URL(`${workerFilesNet.base(w)}/files/v1${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return new Promise((resolve, reject) => {
    // Уже отменено: событие abort больше не придёт, запрос не отправлять.
    if (o.signal?.aborted) return reject(new WorkerFilesError('WORKER_FILES_FAILED', 'отменено'));
    const req = request(url, {
      method, agent, headers: o.range ? { Range: `bytes=${o.range.start}-${o.range.end}` } : {},
    });
    const abort = () => req.destroy(new WorkerFilesError('WORKER_FILES_FAILED', 'отменено'));
    o.signal?.addEventListener('abort', abort, { once: true });
    req.setTimeout(o.timeoutMs, () => req.destroy(new WorkerFilesError('WORKER_OFFLINE', 'нет ответа')));
    req.on('error', (e) => {
      o.signal?.removeEventListener('abort', abort);
      reject(e instanceof WorkerFilesError ? e : new WorkerFilesError('WORKER_OFFLINE', (e as NodeJS.ErrnoException).code ?? 'сеть'));
    });
    req.on('response', (res) => {
      // Отмена действует и на чтение тела: слушатель снимается, когда ответ закрыт.
      res.once('close', () => o.signal?.removeEventListener('abort', abort));
      // Дальше — тело: обрыв по паузе между кусками.
      req.setTimeout(BODY_IDLE_MS, () => req.destroy(new WorkerFilesError('WORKER_OFFLINE', 'тело оборвалось')));
      resolve(res);
    });
    req.end();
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

/** Содержимое папки path ('' — корень). */
export async function listFolder(w: WorkerRecord, path: string): Promise<WorkerFolderView> {
  checkPath(path, true);
  const v = await getJson(w, '/list', { path }, JSON_TIMEOUT_MS);
  if (!Array.isArray(v.entries)) throw new WorkerFilesError('WORKER_FILES_FAILED', 'список не той формы');
  const entries: WorkerFileEntry[] = [];
  for (const e of v.entries.slice(0, 10_000) as Record<string, unknown>[]) {
    if (!e || typeof e.name !== 'string' || !isWorkerPath(e.name) || typeof e.dir !== 'boolean' || !isCount(e.size) || !isCount(e.mtime)) continue;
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
