import { randomBytes } from 'node:crypto';
import { applyPackage, previewPackage, type ImportPlan } from './import.ts';
import type { Deps } from '../ports.ts';
import { ImportError, MAX_IMPORT_BYTES, MAX_TOTAL_BYTES, MAX_UNPACKED, type ExportPackage } from './read.ts';
import { parsePackage } from './parse.ts';

// Загруженные для импорта файлы — в памяти сервера, пока пользователь смотрит, что внутри, и подтверждает импорт.
// Файл приходит частями (каждая меньше bodyLimit сервера), разобранный пакет хранится до импорта.
// Перезапуск сервера всё забывает — интерфейс тогда предложит загрузить файл заново (UPLOAD_EXPIRED).
//
// Память: файл почти целиком — изображения (в ZIP без сжатия), и до записи в базу он живёт в памяти
// в нескольких видах (части → склеенный буфер → извлечённые картинки пакета), поэтому лимиты жёсткие:
// размер файла, один незавершённый импорт на пользователя и общий потолок на процесс. Настоящие файлы
// экспорта маленькие (фото при загрузке ужимаются до 1600 px, сканы — до 2400 px): единицы-десятки МБ.

const TTL_MS = 30 * 60_000;
export { MAX_IMPORT_BYTES, MAX_TOTAL_BYTES };
/** Незавершённых импортов у одного пользователя: новая загрузка вытесняет прежнюю. */
const PER_USER = 1;
/**
 * Брошенная загрузка (окно закрыли, вкладку забыли) хранится до TTL_MS, но место занимает, только пока оно никому не
 * нужно: не хватает другим — прежде всего уходит то, к чему не обращались IDLE_MS. Вернётся её хозяин —
 * UPLOAD_EXPIRED, файл загружают заново.
 */
export const IDLE_MS = 5 * 60_000;
/** Забытые загрузки убираются и без обращений к хранилищу. */
const SWEEP_MS = 60_000;

interface Upload {
  userId: string;
  chunks: Buffer[];
  /** До проверки — сжатый файл, во время проверки — с резервом, затем — оценка распакованного пакета. */
  size: number;
  touched: number;
  pkg: ExportPackage | null;
  busy?: boolean;
  plan?: ImportPlan;
  result?: Awaited<ReturnType<typeof applyPackage>>;
}

const uploads = new Map<string, Upload>();

function sweep() {
  const now = Date.now();
  for (const [id, u] of uploads) if (!u.busy && now - u.touched > TTL_MS) uploads.delete(id);
}

setInterval(sweep, SWEEP_MS).unref();

/** Есть ли место ещё под bytes; нет — освобождается за счёт брошенных загрузок, если их хватит. keep — не трогать. */
function makeRoom(bytes: number, limit: number, keep?: string): boolean {
  let over = totalBytes() + bytes - limit;
  if (over <= 0) return true;
  const drop: string[] = [];
  for (const [id, u] of [...uploads].sort((a, b) => a[1].touched - b[1].touched)) {
    if (over <= 0 || Date.now() - u.touched < IDLE_MS) break;
    if (id === keep || u.busy || !u.size) continue;
    drop.push(id);
    over -= u.size;
  }
  if (over > 0) return false;
  for (const id of drop) uploads.delete(id);
  return true;
}

// Оставляем место для распаковки хотя бы одной загрузки, даже когда все ждут проверки.
const canAppend = (bytes: number, keep?: string) => makeRoom(bytes, MAX_TOTAL_BYTES - MAX_UNPACKED, keep);
const totalBytes = () => [...uploads.values()].reduce((n, u) => n + u.size, 0);

/** Добавить часть файла; без uploadId — начать новую загрузку. */
export function appendChunk(userId: string, uploadId: string | undefined, chunk: Buffer): string {
  sweep();
  if (!chunk.length || chunk.length > MAX_IMPORT_BYTES) throw new ImportError('BAD_FILE');
  if (uploadId) {
    const u = getUpload(userId, uploadId);
    if (u.busy || u.chunks.length >= 1024) throw new ImportError('IMPORT_BUSY');
    if (u.pkg || u.result) throw new ImportError('UPLOAD_EXPIRED');
    if (u.size + chunk.length > MAX_IMPORT_BYTES) {
      uploads.delete(uploadId);
      throw new ImportError('FILE_TOO_LARGE');
    }
    if (!canAppend(chunk.length, uploadId)) {
      uploads.delete(uploadId);
      throw new ImportError('IMPORT_BUSY');
    }
    u.chunks.push(chunk);
    u.size += chunk.length;
    u.touched = Date.now();
    return uploadId;
  }
  // Прежние загрузки этого пользователя (сверх PER_USER - 1) освобождаются: он начал заново.
  const mine = [...uploads.entries()].filter(([, u]) => u.userId === userId).sort((a, b) => a[1].touched - b[1].touched);
  if (mine.some(([, u]) => u.busy)) throw new ImportError('IMPORT_BUSY');
  for (const [id] of mine.slice(0, Math.max(0, mine.length - PER_USER + 1))) uploads.delete(id);
  if (!canAppend(chunk.length)) throw new ImportError('IMPORT_BUSY');
  const id = randomBytes(16).toString('base64url');
  uploads.set(id, { userId, chunks: [chunk], size: chunk.length, touched: Date.now(), pkg: null });
  return id;
}

export function getUpload(userId: string, uploadId: string): Upload {
  sweep();
  const u = uploads.get(uploadId);
  if (!u || u.userId !== userId) throw new ImportError('UPLOAD_EXPIRED');
  u.touched = Date.now();
  return u;
}

/** Файл целиком (части склеиваются один раз; на время склейки файл в памяти дважды — потому и лимит на размер). */
export function uploadBytes(u: Upload): Uint8Array {
  if (u.chunks.length > 1) u.chunks = [Buffer.concat(u.chunks)];
  return u.chunks[0] ?? new Uint8Array();
}

export function dropUpload(uploadId: string) {
  uploads.delete(uploadId);
}

export async function inspectUpload(deps: Deps, userId: string, id: string, password: string) {
  const u = getUpload(userId, id);
  if (u.busy) throw new ImportError('IMPORT_BUSY');
  if (u.result) throw new ImportError('UPLOAD_EXPIRED');
  if (u.plan) return u.plan.preview;
  const original = u.size;
  if (!makeRoom(MAX_UNPACKED, MAX_TOTAL_BYTES, id)) throw new ImportError('IMPORT_BUSY');
  u.busy = true;
  u.size += MAX_UNPACKED;
  try {
    const pkg = await parsePackage(uploadBytes(u), password);
    const media = [...pkg.media.values()].reduce((n, m) => n + m.bytes.length, 0);
    // Резерв для строк и объектов JSON, кроме самих бинарных вложений.
    const retained = Math.max(original, media + 3 * (pkg.unpackedBytes - media));
    if (!makeRoom(retained - u.size, MAX_TOTAL_BYTES, id)) throw new ImportError('IMPORT_BUSY');
    u.size = Math.max(u.size, retained);
    const plan = await previewPackage(deps, userId, pkg);
    u.chunks = [];
    u.size = retained;
    u.pkg = pkg;
    u.plan = plan;
    return plan.preview;
  } finally {
    if (!u.pkg) u.size = original;
    u.touched = Date.now();
    u.busy = false;
  }
}

export async function commitUpload(deps: Deps, userId: string, id: string) {
  const u = getUpload(userId, id);
  if (u.result) return u.result;
  if (u.busy) throw new ImportError('IMPORT_BUSY');
  if (!u.pkg || !u.plan) throw new ImportError('UPLOAD_EXPIRED');
  u.busy = true;
  try {
    u.result = await applyPackage(deps, userId, u.pkg, u.plan);
    u.pkg = null;
    u.plan = undefined;
    u.size = 0;
    return u.result;
  } catch (err) {
    // Новый план всегда требует нового подтверждения.
    dropUpload(id);
    throw err;
  } finally {
    u.busy = false;
    u.touched = Date.now();
  }
}
