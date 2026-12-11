import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, constants, mkdir, readFile, rename, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  ARCHIVE_FORMAT_EXT, MEDIA_FILE_MAX_BYTES, SERVER_MEDIA_MAX_BYTES, SERVER_MEDIA_TYPES, isDataUrl, mediaBytes, newId, serverMediaRef, serverMediaUrl,
  type ArchiveFormat, type ArchiveStoreView, type Dossier, type DossierItem, type ServerMediaExt,
} from '@ft/shared';
import { StoreRefused, type ByteRange, type Deps, type StoredArchiveFile } from '../ports.ts';

// Хранилище файлов пользователей на диске сервера ([userstorage] store-dir): архивы страниц и медиафайлы досье
// больше лимита встраивания. Файл — <каталог>/<владелец>/<id>.<расширение>.
// Учёт (чьи файлы, сколько занято, квоты) — deps.archiveStore; здесь только диск. Имя файла строится из id строки
// учёта и id владельца, из запроса в путь ничего не попадает.
// Медиафайл приходит потоком без известной заранее контрольной суммы: он пишется во временный файл (<каталог>/tmp),
// тип определяется по сигнатуре, и только потом место занимается в учёте, а файл переносится на место.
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

function pathOf(f: { ownerId: string; id: string; format: string }) {
  if (!SAFE.test(f.ownerId) || !SAFE.test(f.id) || !/^[a-z0-9]{1,8}$/.test(f.format)) throw new Error('хранилище: недопустимый идентификатор');
  return join(dir, f.ownerId, `${f.id}.${f.format}`);
}

/** Временные файлы загрузок; каталог владельца так называться не может (id — UUID). */
const tmpDir = () => join(dir, 'tmp');

/** Не привязанные к элементу досье медиафайлы (загрузили и закрыли окно) убираются через час. */
const UNATTACHED_MS = 3600_000;

async function sweepUnattached(deps: Deps) {
  try {
    const lost = await deps.archiveStore.unattached(new Date(Date.now() - UNATTACHED_MS));
    await dropStored(deps, lost.map((f) => f.id));
  } catch (e) {
    console.warn(`хранилище: непривязанные медиафайлы не убраны: ${(e as Error).message}`);
  }
}

/** Каталог создаётся при старте; недоступный для записи — ошибка запуска. Затем убираются следы прошлых сбоев. */
export async function initArchiveStore(deps: Deps, storeDir: string, log: (msg: string) => void) {
  if (!storeDir) return;
  try {
    await mkdir(storeDir, { recursive: true });
    await access(storeDir, constants.R_OK | constants.W_OK);
  } catch (e) {
    throw new Error(`[userstorage] store-dir: каталог ${storeDir} недоступен для записи: ${(e as Error).message}`);
  }
  dir = storeDir;
  // Недописанные загрузки прошлого запуска.
  await rm(tmpDir(), { recursive: true, force: true }).catch(() => {});
  await mkdir(tmpDir(), { recursive: true });
  await sweepUnattached(deps);
  setInterval(() => void sweepUnattached(deps), UNATTACHED_MS / 4).unref();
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

  const rows = files.map((f) => ({
    id: newId(), ownerId, kind: 'archive' as const, ...place, format: ARCHIVE_FORMAT_EXT[f.format], mime: null, size: f.size, sha256: f.sha256,
  }));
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

// ---------- Медиафайлы досье ----------

/** Загрузка не принята: TYPE — не картинка (JPEG, PNG, GIF, WebP) и не PDF; SIZE — пустой или больше предела. */
export class MediaRefused extends Error {
  constructor(public readonly code: 'TYPE' | 'SIZE') {
    super(`MEDIA_${code}`);
  }
}

/** Сколько первых байт нужно, чтобы узнать тип. */
const HEAD_BYTES = 16;

/** Тип файла по сигнатуре: заявленному браузером типу веры нет — файл потом отдаётся с этим Content-Type. */
export function sniffMedia(head: Buffer): ServerMediaExt | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  const text = head.toString('latin1');
  if (text.startsWith('GIF87a') || text.startsWith('GIF89a')) return 'gif';
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') return 'webp';
  if (text.startsWith('%PDF-')) return 'pdf';
  return null;
}

export interface StoredMedia {
  id: string;
  url: string;
  size: number;
  mime: string;
  ext: ServerMediaExt;
}

/**
 * Принять медиафайл досье в хранилище в счёт квоты владельца. declared — заявленный размер (Content-Length): по нему
 * отказ выдаётся до приёма тела; окончательно место занимается по принятому размеру. Файл остаётся непривязанным
 * (itemId = null), пока не сохранён элемент досье с его адресом; itemId задан — привязан сразу (импорт).
 */
export async function storeMedia(
  deps: Deps, ownerId: string, place: { dossierId: string; itemId?: string }, body: Readable, declared: number, signal?: AbortSignal,
): Promise<StoredMedia> {
  if (!dir) throw new StoreOff();
  if (!(declared > 0) || declared > SERVER_MEDIA_MAX_BYTES) throw new MediaRefused('SIZE');
  const usage = await deps.archiveStore.usage(ownerId);
  if (usage.quota <= 0) throw new StoreRefused('DENIED');
  if (usage.used + declared > usage.quota) throw new StoreRefused('QUOTA');
  const disk = await storeDisk();
  if (disk && disk.free - declared < (await deps.archiveStore.settings()).minFree) throw new StoreRefused('FULL');

  const id = newId();
  const part = join(tmpDir(), `${id}.part`);
  let final: string | null = null;
  let reserved = false;
  try {
    const hash = createHash('sha256');
    let bytes = 0;
    let head = Buffer.alloc(0);
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        bytes += chunk.length;
        if (head.length < HEAD_BYTES) head = Buffer.concat([head, chunk.subarray(0, HEAD_BYTES - head.length)]);
        cb(bytes > declared ? new MediaRefused('SIZE') : null, chunk);
      },
    });
    await pipeline(body, count, createWriteStream(part, { flags: 'wx' }), { signal });
    if (bytes === 0) throw new MediaRefused('SIZE');
    const ext = sniffMedia(head);
    if (!ext) throw new MediaRefused('TYPE');
    const mime = SERVER_MEDIA_TYPES[ext];
    const row = {
      id, ownerId, kind: 'media' as const, dossierId: place.dossierId, itemId: place.itemId ?? null, archiveId: null,
      format: ext, mime, size: bytes, sha256: hash.digest('hex'),
    };
    await deps.archiveStore.reserve([row]);
    reserved = true;
    await mkdir(join(dir, ownerId), { recursive: true });
    final = pathOf(row);
    await rename(part, final);
    await deps.archiveStore.commit([id]);
    return { id, url: serverMediaUrl(place.dossierId, id), size: bytes, mime, ext };
  } catch (e) {
    await rm(part, { force: true }).catch(() => {});
    if (final) await rm(final, { force: true }).catch(() => {});
    if (reserved) await deps.archiveStore.remove([id]).catch(() => {});
    throw e;
  }
}

/** Медиафайл досье для отдачи: строка — медиа этого досье, записана, файл на диске того же размера. */
export async function openStoredMedia(deps: Deps, dossierId: string, fileId: string): Promise<{
  file: StoredArchiveFile; mime: string; open: (range?: ByteRange) => NodeJS.ReadableStream; path: string;
} | null> {
  if (!dir) return null;
  const f = await deps.archiveStore.get(fileId);
  if (!f || f.kind !== 'media' || f.state !== 'stored' || f.dossierId !== dossierId || !f.mime) return null;
  const path = pathOf(f);
  const st = await stat(path).catch(() => null);
  if (!st?.isFile() || st.size !== f.size) return null;
  return { file: f, mime: f.mime, path, open: (range) => createReadStream(path, range ? { start: range.start, end: range.end } : undefined) };
}

/**
 * Досье, в котором медиафайлы из хранилища сервера заменены встроенными (data URL): для файла экспорта и отчёта PDF —
 * они читают картинки из самого элемента. Файл, которого нет (или чужого досье), остаётся адресом. imagesOnly —
 * PDF-документы не трогать (в отчёте они только перечисляются).
 */
export async function inlineServerMedia(deps: Deps, d: Dossier, opts: { imagesOnly?: boolean } = {}): Promise<Dossier> {
  if (!dir || !d.items.some((i) => i.type === 'media' && serverMediaRef(i.url))) return d;
  const inlined = new Map<string, string>();
  const items = await Promise.all(d.items.map(async (i) => {
    if (i.type !== 'media') return i;
    const ref = serverMediaRef(i.url);
    if (!ref || ref.dossierId !== d.id) return i;
    const got = await openStoredMedia(deps, d.id, ref.fileId);
    if (!got || (opts.imagesOnly && got.mime === 'application/pdf')) return i;
    try {
      const url = `data:${got.mime};base64,${(await readFile(got.path)).toString('base64')}`;
      inlined.set(i.url, url);
      return { ...i, url };
    } catch {
      return i;
    }
  }));
  return { ...d, items, coverMediaUrl: (d.coverMediaUrl && inlined.get(d.coverMediaUrl)) || d.coverMediaUrl };
}

/**
 * Импорт: встроенные медиафайлы больше лимита встраивания (в файле экспорта они лежат целиком) переносятся в
 * хранилище сервера в счёт квоты импортирующего. Нет квоты, места или тип не подходит — файл остаётся встроенным,
 * как и было до появления хранилища. stored — id принятых файлов (убрать, если досье сохранить не удалось).
 */
export async function offloadDossierMedia<T extends { items: DossierItem[]; coverMediaUrl: string | null }>(
  deps: Deps, ownerId: string, dossierId: string, content: T,
): Promise<{ content: T; stored: string[] }> {
  const stored: string[] = [];
  if (!dir) return { content, stored };
  const moved = new Map<string, string>();
  const items: DossierItem[] = [];
  for (const i of content.items) {
    if (i.type !== 'media' || !isDataUrl(i.url) || mediaBytes(i.url) <= MEDIA_FILE_MAX_BYTES) {
      items.push(i);
      continue;
    }
    const m = /^data:[^;,]*((?:;[^;,]*)*),/.exec(i.url);
    try {
      if (!m || !m[1]!.toLowerCase().includes(';base64')) throw new MediaRefused('TYPE');
      const bytes = Buffer.from(i.url.slice(m[0].length), 'base64');
      const saved = await storeMedia(deps, ownerId, { dossierId, itemId: i.id }, Readable.from([bytes]), bytes.length);
      stored.push(saved.id);
      moved.set(i.url, saved.url);
      items.push({ ...i, url: saved.url, ...(saved.ext === 'pdf' ? { format: 'pdf' as const } : {}) });
    } catch (e) {
      if (!(e instanceof StoreRefused || e instanceof StoreOff || e instanceof MediaRefused)) console.warn(`хранилище: медиафайл импорта остался встроенным: ${(e as Error).message}`);
      items.push(i);
    }
  }
  return { content: { ...content, items, coverMediaUrl: (content.coverMediaUrl && moved.get(content.coverMediaUrl)) || content.coverMediaUrl }, stored };
}

/** Убрать файлы из хранилища: строки учёта (место освобождается сразу) и сами файлы. Ошибки диска — в журнал. */
export async function dropStored(deps: Deps, ids: string[]) {
  if (!ids.length) return;
  const gone = await deps.archiveStore.remove(ids);
  if (!dir) return;
  for (const f of gone) {
    const path = pathOf(f);
    for (const p of [path, `${path}.part`]) {
      await rm(p, { force: true }).catch((e: unknown) => console.warn(`хранилище: файл ${f.id} не удалён: ${(e as Error).message}`));
    }
  }
}

/**
 * Убрать из хранилища всё, что относится к досье (или к одному его элементу): их удалили. keep — id файлов, которые
 * остаются (новый файл изменённого элемента, файлы только что импортированного содержимого).
 */
export async function dropDossierStore(deps: Deps, dossierId: string, itemId?: string, keep?: ReadonlySet<string>) {
  try {
    const files = await deps.archiveStore.byDossier(dossierId, itemId);
    await dropStored(deps, files.filter((f) => !keep?.has(f.id)).map((f) => f.id));
  } catch (e) {
    console.warn(`хранилище архивов: файлы досье ${dossierId} не убраны: ${(e as Error).message}`);
  }
}

export type { StoredArchiveFile };
