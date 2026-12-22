import { TempFiles } from './temp.ts';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, constants, mkdir, readFile, rename, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  ARCHIVE_FORMAT_EXT, DOSSIER_MEDIA_MAX_BYTES, MEDIA_FILE_MAX_BYTES, itemImages, SERVER_MEDIA_MAX_BYTES, SERVER_MEDIA_TYPES, isDataUrl, mediaBytes, newId, serverMediaRef, serverMediaUrl,
  type ArchiveFormat, type ArchiveStoreView, type Dossier, type DossierItem, type ServerMediaExt,
} from '@ft/shared';
import type { DocumentBudget } from '../limits.ts';
import { Conflict, StoreRefused, type ByteRange, type Deps, type StoredArchiveFile } from '../ports.ts';
import { inspectWacz, type WaczInfo } from './wacz.ts';

// Хранилище файлов пользователей на диске сервера ([userstorage] store-dir): архивы страниц и медиафайлы досье
// больше лимита встраивания. Файл — <каталог>/<владелец>/<id>.<расширение>.
// Учёт (чьи файлы, сколько занято, квоты) — deps.archiveStore; здесь только диск. Имя файла строится из id строки
// учёта и id владельца, из запроса в путь ничего не попадает.
// Медиафайл приходит потоком без известной заранее контрольной суммы: он пишется во временный файл (<каталог>/tmp),
// после резерва объявленного размера. До переноса уточняются тип по сигнатуре и контрольная сумма.
// Порядок сохранения: занять место (reserve — проверка квоты) → записать во временное имя, сверяя размер и sha256 →
// переименовать → commit. Сбой на любом шаге убирает и файлы, и строки; оставшееся после падения сервера (строки
// reserved старше часа) убирается после истечения аренды.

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
let temp: TempFiles;
let sweepTimer: NodeJS.Timeout | undefined;

export function stopArchiveStore() {
  clearInterval(sweepTimer);
  temp?.stop();
}

/** Не привязанные к элементу досье медиафайлы (загрузили и закрыли окно) убираются через час. */
const UNATTACHED_MS = 3600_000;

async function sweepUnattached(deps: Deps) {
  try {
    await finishDeletes(deps, await deps.archiveStore.pendingDeletes());
    const before = new Date(Date.now() - UNATTACHED_MS);
    const stale = await deps.archiveStore.stale(before);
    const abandoned: string[] = [];
    for (const f of stale) if (await temp.abandoned(f.id, f.tempOwner, before)) abandoned.push(f.id);
    if (abandoned.length) await finishDeletes(deps, await deps.archiveStore.markDeleting(abandoned, before, true));
    await temp.sweep(before);
    const lost = await deps.archiveStore.unattached(before);
    if (lost.length) await finishDeletes(deps, await deps.archiveStore.markDeleting(lost.map((f) => f.id), before));
    const orphans = await deps.archiveStore.dropOrphanArchives(before);
    if (orphans.length) {
      console.info(`хранилище: убрано файлов архивов без записи в досье: ${orphans.length}`);
      await finishDeletes(deps, orphans);
    }
  } catch (e) {
    console.warn(`хранилище: брошенные файлы не убраны: ${(e as Error).message}`);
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
  stopArchiveStore();
  dir = storeDir;
  temp = new TempFiles(join(dir, 'tmp'));
  await temp.start();
  await sweepUnattached(deps);
  sweepTimer = setInterval(() => void sweepUnattached(deps), UNATTACHED_MS / 4).unref();
  log('Хранилище и временный каталог готовы');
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

/**
 * Есть ли вообще место под новый файл владельца (хоть байт): null — есть, иначе отказ. Для долгой работы, итог которой
 * нужно сохранить: точную проверку по размеру сделает reserve.
 */
export async function storeRefusal(deps: Deps, ownerId: string): Promise<StoreRefused | StoreOff | null> {
  if (!dir) return new StoreOff();
  const u = await deps.archiveStore.usage(ownerId);
  if (u.quota <= 0) return new StoreRefused('DENIED');
  if (u.used >= u.quota) return new StoreRefused('QUOTA');
  const { totalLimit, minFree } = await deps.archiveStore.settings();
  if (totalLimit > 0 && (await deps.archiveStore.total()).used >= totalLimit) return new StoreRefused('FULL');
  const disk = await storeDisk();
  return !disk || disk.free <= minFree ? new StoreRefused('FULL') : null;
}

async function freeBytes() {
  const disk = await storeDisk();
  if (!disk) throw new StoreRefused('FULL');
  return disk.free;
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
  const rows = files.map((f) => ({
    id: newId(), tempOwner: temp.owner, ownerId, kind: 'archive' as const, ...place, format: ARCHIVE_FORMAT_EXT[f.format], mime: null, size: f.size, sha256: f.sha256,
  }));
  const ids = rows.map((r) => r.id);
  temp.begin(ids);
  try {
    await deps.archiveStore.reserve(rows, freeBytes);
  } catch (e) {
    temp.end(ids);
    throw e;
  }
  try {
    await mkdir(join(dir, ownerId), { recursive: true });
    for (const [i, f] of files.entries()) {
      const path = pathOf(rows[i]!);
      const part = temp.part(rows[i]!.id);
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
    await deps.archiveStore.commit(ids);
  } catch (e) {
    await dropStored(deps, ids).catch((err) => console.warn('archive: cleanup failed', err));
    throw e;
  } finally {
    temp.end(ids);
  }
  return ids;
}

/**
 * Готовый WACZ, загруженный с компьютера, — в хранилище в счёт квоты владельца (подключение архива, снятого другим
 * сервисом). declared — Content-Length: по нему отказ до приёма тела. Тело пишется во временный файл, проверяется
 * (inspectWacz — не WACZ: WaczRefused) и только потом переносится. Ответ — строка учёта, размер, sha256 и сведения
 * из datapackage.json. Строка сразу привязана к ссылке (itemId, archiveId): запись в досье делает вызывающий; не
 * вышло — dropStored.
 */
export async function storeWacz(
  deps: Deps, ownerId: string, place: { dossierId: string; itemId: string; archiveId: string }, body: Readable, declared: number, maxBytes: number,
  signal?: AbortSignal,
): Promise<{ id: string; size: number; sha256: string; info: WaczInfo }> {
  if (!dir) throw new StoreOff();
  if (!(declared > 0) || declared > maxBytes) throw new MediaRefused('SIZE');
  const id = newId();
  const part = temp.part(id);
  const row = {
    id, tempOwner: temp.owner, ownerId, kind: 'archive' as const, ...place, format: 'wacz', mime: null, size: declared, sha256: '0'.repeat(64),
  };
  temp.begin([id]);
  try {
    await deps.archiveStore.reserve([row], freeBytes);
  } catch (e) {
    temp.end([id]);
    throw e;
  }
  try {
    const hash = createHash('sha256');
    let bytes = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        bytes += chunk.length;
        cb(bytes > declared ? new MediaRefused('SIZE') : null, chunk);
      },
    });
    await pipeline(body, count, createWriteStream(part, { flags: 'wx' }), { signal });
    if (bytes !== declared) throw new MediaRefused('SIZE');
    const info = await inspectWacz(part);
    const sha256 = hash.digest('hex');
    await deps.archiveStore.describeMedia(id, { format: 'wacz', mime: null, sha256 });
    await mkdir(join(dir, ownerId), { recursive: true });
    await rename(part, pathOf(row));
    await deps.archiveStore.commit([id]);
    return { id, size: bytes, sha256, info };
  } catch (e) {
    await dropStored(deps, [id]).catch((err) => console.warn('wacz: cleanup failed', err));
    throw e;
  } finally {
    temp.end([id]);
  }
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
 * отказ выдаётся до приёма тела; размер резерва сверяется с принятым. Файл остаётся непривязанным
 * (itemId = null), пока не сохранён элемент досье с его адресом; itemId задан — привязан сразу (импорт).
 */
export async function storeMedia(
  deps: Deps, ownerId: string, place: { dossierId: string; itemId?: string }, body: Readable, declared: number, signal?: AbortSignal,
): Promise<StoredMedia> {
  if (!dir) throw new StoreOff();
  if (!(declared > 0) || declared > SERVER_MEDIA_MAX_BYTES) throw new MediaRefused('SIZE');
  const id = newId();
  const part = temp.part(id);
  const row = {
    id, tempOwner: temp.owner, ownerId, kind: 'media' as const, dossierId: place.dossierId, itemId: place.itemId ?? null, archiveId: null,
    format: 'upload', mime: null, size: declared, sha256: '0'.repeat(64),
  };
  temp.begin([id]);
  try {
    await deps.archiveStore.reserve([row], freeBytes);
  } catch (e) {
    temp.end([id]);
    throw e;
  }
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
    if (bytes !== declared) throw new MediaRefused('SIZE');
    const ext = sniffMedia(head);
    if (!ext) throw new MediaRefused('TYPE');
    const mime = SERVER_MEDIA_TYPES[ext];
    const info = { format: ext, mime, sha256: hash.digest('hex') };
    await deps.archiveStore.describeMedia(id, info);
    await mkdir(join(dir, ownerId), { recursive: true });
    await rename(part, pathOf({ ...row, ...info }));
    await deps.archiveStore.commit([id]);
    return { id, url: serverMediaUrl(place.dossierId, id), size: bytes, mime, ext };
  } catch (e) {
    await dropStored(deps, [id]).catch((err) => console.warn('media: cleanup failed', err));
    throw e;
  } finally {
    temp.end([id]);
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
export async function inlineServerMedia(deps: Deps, d: Dossier, opts: { imagesOnly?: boolean; budget: DocumentBudget }): Promise<Dossier> {
  if (!dir || !d.items.some((i) => i.type === 'media' && serverMediaRef(i.url))) return d;
  const inlined = new Map<string, string>();
  const inline = async (i: DossierItem) => {
    if (i.type !== 'media') return i;
    const ref = serverMediaRef(i.url);
    if (!ref || ref.dossierId !== d.id) return i;
    const got = await openStoredMedia(deps, d.id, ref.fileId);
    if (!got || (opts.imagesOnly && got.mime === 'application/pdf')) return i;
    opts.budget.take(got.file.size);
    try {
      const url = `data:${got.mime};base64,${(await readFile(got.path)).toString('base64')}`;
      inlined.set(i.url, url);
      return { ...i, url };
    } catch {
      return i;
    }
  };
  const items: DossierItem[] = [];
  for (const i of d.items) items.push(await inline(i));
  return { ...d, items, coverMediaUrl: (d.coverMediaUrl && inlined.get(d.coverMediaUrl)) || d.coverMediaUrl };
}

type MediaContent = { items: DossierItem[]; coverMediaUrl: string | null };

/**
 * Импорт, до транзакции: встроенные медиафайлы больше лимита встраивания (в файле экспорта они лежат целиком)
 * записываются в хранилище сервера. Досье может ещё не быть, поэтому файлы пока ничьи (dossierId — заглушка) и станут
 * его файлами в транзакции (withStoredMedia + archiveStore.adopt); брошенные уберёт уборка непривязанных. Ответ —
 * номер элемента → файл. Если квоты нет, импорта не будет.
 */
export async function offloadDossierMedia(deps: Deps, ownerId: string, content: MediaContent, staged: StoredMedia[]): Promise<Map<number, StoredMedia>> {
  const dossierId = newId();
  // Снимки и миниатюры вне хранилища. Бюджет для них резервируется первым.
  const fixed = content.items.flatMap(i => i.type === 'media' ? (i.thumbUrl ? [i.thumbUrl] : []) : itemImages(i));
  if (fixed.some(url => mediaBytes(url) > MEDIA_FILE_MAX_BYTES)) throw new Conflict('MEDIA_TOO_LARGE');
  let left = DOSSIER_MEDIA_MAX_BYTES - fixed.reduce((n, url) => n + mediaBytes(url), 0);
  if (left < 0) throw new Conflict('MEDIA_QUOTA');
  const moved = new Map<number, StoredMedia>();
  for (const [n, i] of content.items.entries()) {
    if (i.type !== 'media' || !isDataUrl(i.url) || mediaBytes(i.url) <= Math.min(left, MEDIA_FILE_MAX_BYTES)) {
      if (i.type === 'media') left -= mediaBytes(i.url);
      continue;
    }
    const m = /^data:[^;,]*((?:;[^;,]*)*),/.exec(i.url);
    try {
      if (!m || !m[1]!.toLowerCase().includes(';base64')) throw new MediaRefused('TYPE');
      const bytes = Buffer.from(i.url.slice(m[0].length), 'base64');
      const saved = await storeMedia(deps, ownerId, { dossierId }, Readable.from([bytes]), bytes.length);
      staged.push(saved);
      moved.set(n, saved);
    } catch (e) {
      if (e instanceof StoreRefused || e instanceof StoreOff || e instanceof MediaRefused) throw new Conflict(e.message);
      throw e;
    }
  }
  if (content.coverMediaUrl && isDataUrl(content.coverMediaUrl) && !content.items.some(i => i.type === 'media' && i.url === content.coverMediaUrl)) {
    throw new Conflict('MEDIA_FILE_GONE');
  }
  return moved;
}

/** Содержимое досье, в котором вынесенные файлы (offloadDossierMedia) указаны адресами в этом досье. */
export function withStoredMedia<T extends MediaContent>(dossierId: string, content: T, files: ReadonlyMap<number, StoredMedia>): T {
  if (!files.size) return content;
  let { coverMediaUrl } = content;
  const items = content.items.map((i, n) => {
    const f = files.get(n);
    if (!f || i.type !== 'media') return i;
    const url = serverMediaUrl(dossierId, f.id);
    if (content.coverMediaUrl === i.url) coverMediaUrl = url;
    return { ...i, url, ...(f.ext === 'pdf' ? { format: 'pdf' as const } : {}) };
  });
  return { ...content, items, coverMediaUrl };
}

/** Сначала закрыть доступ, освободить квоту только после успешного удаления файлов. */
export async function dropStored(deps: Deps, ids: string[]) {
  if (!ids.length) return;
  await finishDeletes(deps, await deps.archiveStore.markDeleting(ids));
}

export async function finishDeletes(deps: Deps, files: StoredArchiveFile[]) {
  if (!dir) return;
  for (const f of files) {
    try {
      // force игнорирует ENOENT даже при исчезновении всего каталога хранилища.
      await access(dir, constants.W_OK);
      const path = pathOf(f);
      await rm(path, { force: true });
      await rm(path + '.part', { force: true });
      if (f.tempOwner || f.kind === 'media') await rm(temp.part(f.id, f.tempOwner ?? null), { force: true });
      await deps.archiveStore.remove([f.id]);
    } catch (e) {
      console.warn(`хранилище: удаление ${f.id} отложено: ${(e as Error).message}`);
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
