import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, constants, mkdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ARCHIVE_FORMAT_EXT, newId, type ArchiveFormat, type ArchiveStoreView } from '@ft/shared';
import { StoreRefused, type ByteRange, type Deps, type StoredArchiveFile } from '../ports.ts';

// Хранилище архивов страниц на диске сервера ([site-archive] store-dir): файл — <каталог>/<владелец>/<id>.<pdf|wacz>.
// Учёт (чьи файлы, сколько занято, квоты) — deps.archiveStore; здесь только диск. Имя файла строится из id строки
// учёта и id владельца, из запроса в путь ничего не попадает.
// Порядок сохранения: занять место (reserve — проверка квоты) → записать во временное имя, сверяя размер и sha256 →
// переименовать → commit. Сбой на любом шаге убирает и файлы, и строки; оставшееся после падения сервера (строки
// reserved старше часа) убирается при старте.

/** Хранилище на сервере не настроено (каталог не задан). */
export class StoreOff extends Error {
  constructor() {
    super('STORE_OFF');
  }
}

let dir = '';

export const storeEnabled = () => dir !== '';

const SAFE = /^[\w-]{1,64}$/;

function pathOf(f: { ownerId: string; id: string; format: ArchiveFormat }) {
  if (!SAFE.test(f.ownerId) || !SAFE.test(f.id)) throw new Error('хранилище архивов: недопустимый идентификатор');
  return join(dir, f.ownerId, `${f.id}.${ARCHIVE_FORMAT_EXT[f.format]}`);
}

/** Каталог создаётся при старте; недоступный для записи — ошибка запуска. Затем убираются следы прошлых сбоев. */
export async function initArchiveStore(deps: Deps, storeDir: string, log: (msg: string) => void) {
  if (!storeDir) return;
  try {
    await mkdir(storeDir, { recursive: true });
    await access(storeDir, constants.R_OK | constants.W_OK);
  } catch (e) {
    throw new Error(`[site-archive] store-dir: каталог ${storeDir} недоступен для записи: ${(e as Error).message}`);
  }
  dir = storeDir;
  const stale = await deps.archiveStore.stale(new Date(Date.now() - 3600_000));
  if (stale.length) {
    await dropStored(deps, stale.map((f) => f.id));
    log(`хранилище архивов: убрано незавершённых сохранений — ${stale.length}`);
  }
}

/** Свободное и общее место тома каталога; null — узнать не удалось. */
export async function storeDisk(): Promise<{ free: number; total: number } | null> {
  if (!dir) return null;
  try {
    const s = await statfs(dir);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

/** Хранилище глазами пользователя: можно ли сохранять и сколько занято. */
export async function storeView(deps: Deps, userId: string): Promise<ArchiveStoreView> {
  if (!dir) return { state: 'off', used: 0, quota: 0 };
  const u = await deps.archiveStore.usage(userId);
  return { state: u.quota > 0 ? 'ok' : 'denied', used: u.used, quota: u.quota };
}

export interface StoreInput {
  format: ArchiveFormat;
  size: number;
  sha256: string;
  open(): NodeJS.ReadableStream;
}

/**
 * Записать файлы одного архива в хранилище в счёт квоты владельца; ответ — id строк учёта в порядке files.
 * Места нет — StoreRefused, хранилище не настроено — StoreOff.
 */
export async function storeFiles(
  deps: Deps, ownerId: string, place: { dossierId: string; itemId: string; archiveId: string }, files: StoreInput[], signal: AbortSignal,
): Promise<string[]> {
  if (!dir) throw new StoreOff();
  const need = files.reduce((n, f) => n + f.size, 0);
  const disk = await storeDisk();
  if (disk && disk.free - need < (await deps.archiveStore.settings()).minFree) throw new StoreRefused('FULL');

  const rows = files.map((f) => ({ id: newId(), ownerId, ...place, format: f.format, size: f.size, sha256: f.sha256 }));
  await deps.archiveStore.reserve(rows);
  const written: string[] = [];
  try {
    await mkdir(join(dir, ownerId), { recursive: true });
    for (const [i, f] of files.entries()) {
      const path = pathOf(rows[i]!);
      const part = `${path}.part`;
      written.push(part, path);
      const hash = createHash('sha256');
      let bytes = 0;
      const count = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          hash.update(chunk);
          bytes += chunk.length;
          // Источник оказался больше заявленного — занятое место посчитано по заявленному размеру.
          cb(bytes > f.size ? new Error('файл больше заявленного размера') : null, chunk);
        },
      });
      await pipeline(f.open() as Readable, count, createWriteStream(part, { flags: 'wx' }), { signal });
      if (bytes !== f.size || hash.digest('hex') !== f.sha256) throw new Error('файл в хранилище не совпал с исходным (размер или sha256)');
      await rename(part, path);
    }
    await deps.archiveStore.commit(rows.map((r) => r.id));
  } catch (e) {
    await Promise.all(written.map((p) => rm(p, { force: true }).catch(() => {})));
    await deps.archiveStore.remove(rows.map((r) => r.id)).catch(() => {});
    throw e;
  }
  return rows.map((r) => r.id);
}

/**
 * Файл для отдачи: строка учёта должна относиться к этой ссылке досье, быть записанной и совпадать с записью в досье
 * по размеру и sha256, а файл — лежать на диске с тем же размером. null — отдавать нечего.
 */
export async function openStored(
  deps: Deps, want: { storeId: string; dossierId: string; itemId: string; size: number; sha256: string },
): Promise<{ size: number; open: (range?: ByteRange) => NodeJS.ReadableStream } | null> {
  if (!dir) return null;
  const f = await deps.archiveStore.get(want.storeId);
  if (!f || f.state !== 'stored' || f.dossierId !== want.dossierId || f.itemId !== want.itemId || f.size !== want.size || f.sha256 !== want.sha256) return null;
  const path = pathOf(f);
  const st = await stat(path).catch(() => null);
  if (!st?.isFile() || st.size !== f.size) return null;
  return { size: f.size, open: (range) => createReadStream(path, range ? { start: range.start, end: range.end } : undefined) };
}

/** Убрать файлы из хранилища: строки учёта (место освобождается сразу) и сами файлы. Ошибки диска — в журнал. */
export async function dropStored(deps: Deps, ids: string[]) {
  if (!ids.length) return;
  const gone = await deps.archiveStore.remove(ids);
  if (!dir) return;
  for (const f of gone) {
    const path = pathOf(f);
    for (const p of [path, `${path}.part`]) {
      await rm(p, { force: true }).catch((e: unknown) => console.warn(`хранилище архивов: файл ${f.id} не удалён: ${(e as Error).message}`));
    }
  }
}

/** Убрать из хранилища всё, что относится к досье (или к одной его ссылке): их удалили. */
export async function dropDossierStore(deps: Deps, dossierId: string, itemId?: string) {
  try {
    const files = await deps.archiveStore.byDossier(dossierId, itemId);
    await dropStored(deps, files.map((f) => f.id));
  } catch (e) {
    console.warn(`хранилище архивов: файлы досье ${dossierId} не убраны: ${(e as Error).message}`);
  }
}

export type { StoredArchiveFile };
