import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { newId, type LinkArchive, type LinkArchiveFile, type WaczPdfLayout, type WaczPdfView } from '@ft/shared';
import { alert } from '../alerting.ts';
import { can } from '../authz.ts';
import { DriveError, SiteArchiveError, StoreRefused, WaczPdfRefused, type Deps } from '../ports.ts';
import { DriveLinkError } from './driveLink.ts';
import { ARCHIVE_MIME, archiveFileName } from './names.ts';
import { missingCode, openRecordFile, type RecordFile } from './recordFile.ts';
import { SaveFailed, addRecordFile, saveErrorCode } from './save.ts';
import { WorkerFilesError, deleteWorkerFile, fileWorker, holdWorkerPaths, putWorkerFile, workerStorePath } from '../worker-files.ts';
import { StoreOff, dropStored, storeEnabled, storeFiles, storeRefusal } from './store.ts';

// PDF из WACZ сохранённого архива ссылки досье: служба архивации воспроизводит главную страницу архива и печатает её
// (её docs/ARCHITECTURE.md §4.2), сайт добавляет PDF в ту же запись. Нужен прежде всего для подключённых готовых WACZ
// (ArchiveWeb.page), у которых PDF нет, но годится для любой записи с WACZ без PDF.
// Куда: в хранилище сервера в счёт квоты заказавшего; нельзя (нет хранилища, квоты, места) — на его Google Диск, если
// архив его же (файлы записи на Диске читаются с Диска того, кто её создал). Задания — в памяти, как проверка sha256:
// печать долгая, страница опрашивает состояние. Служба печатает по одной, поэтому и здесь очередь одна на процесс.

interface PdfJob extends WaczPdfView {
  userId: string;
  ctrl: AbortController;
  finishedAt: number | null;
}

export interface WaczPdfOrder {
  userId: string;
  dossierId: string;
  itemId: string;
  archiveId: string;
  layout: WaczPdfLayout;
}

const jobs = new Map<string, PdfJob>();
const KEEP_MS = 10 * 60_000;
/** Заданий в очереди и в работе: на пользователя и на процесс. */
const MAX_PER_USER = 3;
const MAX_PENDING = 10;

/** Отказ запуска: WACZ_PDF_BUSY. */
export class WaczPdfBusy extends Error {
  constructor() {
    super('WACZ_PDF_BUSY');
  }
}

/** Отказ запуска: печать для этой записи уже заказал другой пользователь — WACZ_PDF_RUNNING. */
export class WaczPdfRunning extends Error {
  constructor() {
    super('WACZ_PDF_RUNNING');
  }
}

const active = (j: PdfJob) => j.state !== 'done' && j.state !== 'failed';

function sweep() {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.finishedAt && now - j.finishedAt > KEEP_MS) jobs.delete(id);
}

const view = (j: PdfJob): WaczPdfView => ({ id: j.id, archiveId: j.archiveId, state: j.state, error: j.error, pages: j.pages, saved: j.saved });

/** Очередь печати: служба печатает по одной (RULEAKS_WACZPDF_CONCURRENCY = 1), лишние ждали бы её отказа BUSY. */
let tail: Promise<unknown> = Promise.resolve();

/** ISO-время записи → метка снимка CDX (14 цифр UTC); не разобралось — null (служба возьмёт последний снимок). */
export function cdxTimestamp(at: string): string | null {
  const t = Date.parse(at);
  return Number.isNaN(t) ? null : new Date(t).toISOString().replace(/[^0-9]/g, '').slice(0, 14);
}

function errorCode(e: unknown, signal: AbortSignal): string {
  if (signal.aborted) return 'ARCHIVE_CANCELLED';
  if (e instanceof WaczPdfRefused) {
    return { NO_PAGE: 'WACZ_PDF_NO_PAGE', UNREADABLE: 'WACZ_PDF_UNREADABLE', TOO_BIG: 'WACZ_PDF_TOO_BIG', BUSY: 'WACZ_PDF_SERVICE_BUSY',
      TIMEOUT: 'WACZ_PDF_TIMEOUT', UNSUPPORTED: 'WACZ_PDF_UNSUPPORTED', SOURCE: 'WACZ_PDF_SOURCE', FAILED: 'WACZ_PDF_FAILED' }[e.code];
  }
  if (e instanceof SiteArchiveError) return e.code === 'PARSE' || e.code === 'HTTP' ? 'ARCHIVE_FAILED' : 'ARCHIVE_UNAVAILABLE';
  if (e instanceof DriveLinkError) return e.message;
  if (e instanceof WorkerFilesError) return e.code;
  if (e instanceof DriveError && (e.code === 'NOT_FOUND' || e.code === 'CHANGED')) return 'ARCHIVE_FILE_GONE';
  // Файл хранилища сервера удалили, пока он читался.
  if ((e as NodeJS.ErrnoException | null)?.code === 'ENOENT') return 'ARCHIVE_FILE_GONE';
  if (e instanceof SaveFailed || e instanceof StoreRefused || e instanceof StoreOff || e instanceof DriveError) return saveErrorCode(e, 'server');
  return 'WACZ_PDF_FAILED';
}

/**
 * Начать печать (права и наличие WACZ без PDF проверил роутер; перед самой печатью они проверяются заново). Для
 * записи, по которой печать уже идёт, — то же задание, но только заказавшему: чужое задание не видно, другому —
 * WaczPdfRunning. Очередь полна — WaczPdfBusy.
 */
export function startWaczPdf(deps: Deps, o: WaczPdfOrder): WaczPdfView {
  sweep();
  const same = [...jobs.values()].find((j) => active(j) && j.archiveId === o.archiveId);
  if (same) {
    if (same.userId !== o.userId) throw new WaczPdfRunning();
    return view(same);
  }
  const pending = [...jobs.values()].filter(active);
  if (pending.length >= MAX_PENDING || pending.filter((j) => j.userId === o.userId).length >= MAX_PER_USER) throw new WaczPdfBusy();
  const job: PdfJob = {
    id: newId(), archiveId: o.archiveId, state: 'queued', error: null, pages: null, saved: null, userId: o.userId, ctrl: new AbortController(), finishedAt: null,
  };
  jobs.set(job.id, job);
  const run = tail.then(() => print(deps, o, job));
  tail = run.catch(() => undefined);
  return view(job);
}

/**
 * Запись и её WACZ на момент печати: пока задание ждало очереди, архив могли убрать из досье, PDF — добавить, права —
 * отнять. Отказ — SaveFailed с кодом.
 */
async function source(deps: Deps, o: WaczPdfOrder): Promise<{ record: LinkArchive; wacz: RecordFile }> {
  const d = await deps.dossiers.get(o.dossierId);
  if (!d || !can(o.userId, 'edit', d)) throw new SaveFailed('NO_RIGHTS');
  const item = d.items.find((i) => i.id === o.itemId);
  if (item?.type !== 'link') throw new SaveFailed('ARCHIVE_RECORD_GONE');
  const record = item.archives?.find((a) => a.id === o.archiveId);
  if (!record) throw new SaveFailed('ARCHIVE_RECORD_GONE');
  if (record.files.some((f) => f.format === 'pdf')) throw new SaveFailed('WACZ_PDF_EXISTS');
  const wacz = await openRecordFile(deps, record, { dossierId: d.id, itemId: o.itemId }, 'wacz');
  // Воркер не на связи — не «файла нет»: код по причине.
  if (typeof wacz === 'string') throw new SaveFailed(missingCode(wacz));
  return { record, wacz };
}

async function print(deps: Deps, o: WaczPdfOrder, job: PdfJob) {
  // Отменено, пока ждало очереди: задание уже закрыто (cancelWaczPdf).
  if (!active(job)) return;
  const signal = job.ctrl.signal;
  try {
    const archiver = deps.siteArchive;
    if (!archiver) throw new SaveFailed('ARCHIVE_DISABLED');
    signal.throwIfAborted();
    job.state = 'running';
    const { record, wacz } = await source(deps, o);
    // Отменили, пока читались права и запись: файл не открывать.
    signal.throwIfAborted();
    const url = record.pageUrl ?? record.url;
    if (!url) throw new SaveFailed('WACZ_PDF_NO_PAGE');
    const nowhere = await waczPdfRefusal(deps, o.userId, record);
    if (nowhere) throw nowhere;
    signal.throwIfAborted();
    const { pdf, pages } = await archiver.waczPdf(
      { size: wacz.size, open: () => wacz.open() }, { url, ts: cdxTimestamp(record.at), layout: o.layout }, signal,
    ).catch((e: unknown) => {
      // Чтение WACZ с Диска автора записи: любой отказ Диска здесь — «файла нет», а не беда с Диском заказавшего
      // (DRIVE_NOT_CONNECTED / DRIVE_REVOKED говорят про «ваш Диск» и относятся только к сохранению PDF ниже).
      if (e instanceof DriveError && !signal.aborted) throw new SaveFailed('ARCHIVE_FILE_GONE');
      throw e;
    });
    signal.throwIfAborted();
    job.state = 'saving';
    job.pages = pages || null;
    job.saved = await save(deps, o, record, url, pdf, signal);
    job.state = 'done';
  } catch (e) {
    job.state = 'failed';
    job.error = errorCode(e, signal);
    if (job.error !== 'ARCHIVE_CANCELLED') console.warn(`wacz-pdf: не сделан (${job.error}): ${(e as Error).message}`);
    if (e instanceof SiteArchiveError && e.code !== 'PARSE') alert(`site-archive:${e.code}`, `Служба архивации страниц: отказ ${e.code} (подробности — в журнале сервера)`);
  } finally {
    job.finishedAt = Date.now();
  }
}

/** Воркер, в папку которого пойдёт PDF: запись сохранена там и её автор — заказавший. */
const workerOf = (record: LinkArchive, userId: string) =>
  (record.storage === 'worker' && record.by === userId ? record.files.find((f) => f.workerSaved && f.workerId)?.workerId : undefined);

/** Файлы записи на Диске читаются с Диска её автора — чужой архив на свой Диск не дополнить. */
const driveFits = async (deps: Deps, record: LinkArchive, userId: string) =>
  !!deps.drive && record.by === userId && !['server', 'worker'].includes(record.storage ?? 'drive') && !!(await deps.driveAccounts.get(userId));

/**
 * Некуда сохранить PDF — отказ ещё до печати (печать — минуты): те же места и в том же порядке, что в save. null —
 * место есть; не поместится сам PDF — откажет уже save.
 */
export async function waczPdfRefusal(deps: Deps, userId: string, record: LinkArchive): Promise<Error | null> {
  const onWorker = workerOf(record, userId);
  if (onWorker) {
    try {
      await fileWorker(deps, userId, onWorker);
      return null;
    } catch (e) {
      if (!(e instanceof WorkerFilesError)) throw e;
    }
  }
  const refused = await storeRefusal(deps, userId);
  return refused && (await driveFits(deps, record, userId)) ? null : refused;
}

/**
 * Сохранить PDF и добавить его в запись; ответ — куда. Запись в папке воркера её автор дополняет туда же, пока воркер
 * на связи; иначе — хранилище сервера, затем Диск.
 */
async function save(deps: Deps, o: WaczPdfOrder, record: LinkArchive, url: string, pdf: Buffer, signal: AbortSignal): Promise<'server' | 'drive' | 'worker'> {
  const sha256 = createHash('sha256').update(pdf).digest('hex');
  const name = archiveFileName(url, record.at, 'pdf');
  const upload = { format: 'pdf' as const, name, mime: ARCHIVE_MIME.pdf, size: pdf.length, sha256, open: () => Readable.from(pdf) };
  const place = { userId: o.userId, dossierId: o.dossierId, itemId: o.itemId, archiveId: record.id };
  const entry = (where: Partial<LinkArchiveFile>): LinkArchiveFile => ({ format: 'pdf', ...where, name, size: pdf.length, sha256 });
  const onWorker = workerOf(record, o.userId);
  if (onWorker) {
    try {
      const worker = await fileWorker(deps, o.userId, onWorker);
      const path = workerStorePath({ dossierId: o.dossierId, itemId: o.itemId, archiveId: record.id }, 'pdf');
      const release = holdWorkerPaths([path]);
      try {
        await putWorkerFile(worker, path, upload, signal);
        await addRecordFile(deps, place, entry({ workerId: worker.id, workerPath: path, workerName: worker.name.slice(0, 64), workerSaved: true }), () => deleteWorkerFile(worker, path));
      } finally {
        release();
      }
      return 'worker';
    } catch (e) {
      if (!(e instanceof WorkerFilesError) || signal.aborted) throw e;
      console.warn(`wacz-pdf: PDF не сохранён у воркера (${e.code}) — сохраняется на сервере`);
    }
  }
  let refused: unknown = new StoreOff();
  if (storeEnabled()) {
    try {
      const [id] = await storeFiles(deps, o.userId, { dossierId: o.dossierId, itemId: o.itemId, archiveId: record.id }, [upload], signal);
      await addRecordFile(deps, place, entry({ storeId: id! }), () => dropStored(deps, [id!]));
      return 'server';
    } catch (e) {
      if (!(e instanceof StoreRefused)) throw e;
      refused = e;
    }
  }
  const drive = deps.drive;
  if (!drive || !(await driveFits(deps, record, o.userId))) throw refused;
  const d = await deps.dossiers.get(o.dossierId);
  if (!d) throw new SaveFailed('NO_RIGHTS');
  let ids: string[];
  try {
    ids = await drive.upload(o.userId, { dossierId: d.id, dossierTitle: d.title, itemId: o.itemId }, [upload], signal);
  } catch (e) {
    if (e instanceof DriveError && e.code === 'REVOKED') await deps.driveAccounts.remove(o.userId);
    throw e;
  }
  await addRecordFile(deps, place, entry({ driveFileId: ids[0]! }), () => drive.trash(o.userId, ids));
  return 'drive';
}

/** Состояние печати — только тому, кто её заказал. */
export function waczPdfJob(userId: string, id: string): WaczPdfView | null {
  const j = jobs.get(id);
  return j && j.userId === userId ? view(j) : null;
}

/** Прервать задание; ждавшее очереди закрывается сразу — иначе оно числилось бы идущим до своей очереди. */
function abort(j: PdfJob) {
  j.ctrl.abort();
  if (j.state !== 'queued') return;
  j.state = 'failed';
  j.error = 'ARCHIVE_CANCELLED';
  j.finishedAt = Date.now();
}

export function cancelWaczPdf(userId: string, id: string) {
  const j = jobs.get(id);
  if (j && j.userId === userId && active(j)) abort(j);
}

/** Остановка сервера: печать и загрузки прерываются. */
export function stopWaczPdf() {
  for (const j of jobs.values()) if (active(j)) abort(j);
}
