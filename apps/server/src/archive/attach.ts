import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { WACZ_ATTACH_MAX_BYTES, WORKER_WACZ_MAX_BYTES, isWorkerPath, newId, type LinkArchive, type WaczAttachView } from '@ft/shared';
import { can } from '../authz.ts';
import type { Deps } from '../ports.ts';
import { DriveLinkError, downloadPublicDrive, type PublicDriveRef } from './driveLink.ts';
import { archiveFileName } from './names.ts';
import { SaveFailed, attachRecord } from './save.ts';
import { dropStored, storeWacz } from './store.ts';
import { WaczRefused, inspectWacz, inspectWaczSource, rangeSource, type WaczInfo } from './wacz.ts';
import { WorkerFilesError, fileWorker, inWorkerStore, openWorkerFile, statFile } from '../worker-files.ts';

// Подключение к ссылке досье готового WACZ, снятого другим сервисом (ArchiveWeb.page, Browsertrix, Webrecorder…):
//  • с компьютера — файл загружается в хранилище сервера в счёт квоты (POST /user-files/wacz/…, user-files.ts);
//  • по ссылке Google Диска, открытой «всем, у кого есть ссылка», — файл скачивается один раз целиком: проверка, что
//    это WACZ, размер и sha256 для записи; сам файл остаётся на Диске владельца ссылки и читается оттуда при каждом
//    просмотре (archive/driveLink.ts). Скачивание идёт фоном, страница опрашивает состояние (in-memory, как задания
//    архивации; после перезапуска сервера пропадает — подключение просто повторяют);
//  • из папки своего воркера (worker-files.ts) — файл проверяется на месте, кусками через туннель (каталог ZIP,
//    datapackage.json, pages.jsonl), sha256 считает сам воркер; файл остаётся у пользователя и читается оттуда, пока
//    воркер на связи. Тоже фоном и в том же списке заданий.
// Подключает только редактор досье с действующим доступом; запись в досье — attachRecord (как у снятых архивов).

type Place = { dossierId: string; itemId: string };

/** Ссылка досье для подключения: редактор, элемент — ссылка. Ответ — адрес ссылки; иначе SaveFailed. */
async function linkOf(deps: Deps, userId: string, p: Place): Promise<string> {
  const d = await deps.dossiers.get(p.dossierId);
  if (!d || !can(userId, 'read', d)) throw new SaveFailed('NOT_FOUND');
  if (!can(userId, 'edit', d)) throw new SaveFailed('NO_RIGHTS');
  const item = d.items.find((i) => i.id === p.itemId);
  if (item?.type !== 'link' || !/^https?:\/\//i.test(item.url)) throw new SaveFailed('NOT_FOUND');
  return item.url;
}

function recordOf(
  userId: string, byName: string | undefined, linkUrl: string, info: WaczInfo, origin: 'upload' | 'drive-link' | 'worker',
  file: Omit<LinkArchive['files'][number], 'format' | 'name'>, archiveId: string,
): LinkArchive {
  const at = info.capturedAt ?? new Date().toISOString();
  return {
    id: archiveId,
    at,
    url: linkUrl,
    by: userId,
    byName,
    storage: origin === 'upload' ? 'server' : origin,
    origin,
    ...(info.mainUrl ? { pageUrl: info.mainUrl } : {}),
    files: [{ format: 'wacz', name: archiveFileName(info.mainUrl ?? linkUrl, at, 'wacz'), ...file }],
  };
}

/** Проверка до приёма тела загрузки: права и сама ссылка. Отказ — SaveFailed. */
export const checkAttachPlace = linkOf;

/** Загруженный с компьютера WACZ: в хранилище (квота) и в досье. Ответ — id записи. */
export async function attachUploadedWacz(deps: Deps, userId: string, p: Place, body: Readable, declared: number, signal: AbortSignal): Promise<string> {
  const linkUrl = await linkOf(deps, userId, p);
  const archiveId = newId();
  // До приёма файла: сбой этого запроса после него оставил бы файл в квоте без записи в досье.
  const user = await deps.users.get(userId);
  const stored = await storeWacz(deps, userId, { ...p, archiveId }, body, declared, WACZ_ATTACH_MAX_BYTES, signal);
  const record = recordOf(userId, user?.displayName, linkUrl, stored.info, 'upload', { storeId: stored.id, size: stored.size, sha256: stored.sha256 }, archiveId);
  return attachRecord(deps, { userId, ...p, linkUrl }, record, () => dropStored(deps, [stored.id]), signal);
}

// ---------- По ссылке Google Диска ----------

interface LinkJob extends WaczAttachView {
  userId: string;
  ctrl: AbortController;
  finishedAt: number | null;
}

const jobs = new Map<string, LinkJob>();
/** Готовое или неудачное подключение помнится столько — страница успевает его прочитать. */
const KEEP_MS = 10 * 60_000;
/** Временные каталоги скачиваний по ссылке Диска — в каталоге временных файлов ОС. */
const TEMP_PREFIX = 'ft-wacz-';
/** Скачиваний сразу на пользователя и на процесс: каждое — до гигабайта через сервер. */
const MAX_PER_USER = 2;
const MAX_RUNNING = 4;

function sweep() {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.finishedAt && now - j.finishedAt > KEEP_MS) jobs.delete(id);
}

const view = (j: LinkJob): WaczAttachView => ({ id: j.id, state: j.state, bytes: j.bytes, total: j.total, error: j.error, archiveId: j.archiveId });

/** Код отказа для страницы: DRIVE_LINK_*, WACZ_*, STORE_*, NO_RIGHTS… */
export function attachErrorCode(e: unknown): string {
  if (e instanceof DriveLinkError || e instanceof WaczRefused || e instanceof SaveFailed || e instanceof WorkerFilesError) return e.message;
  return 'ARCHIVE_ATTACH_FAILED';
}

/**
 * Начать подключение по ссылке Google Диска; права и ссылка проверяются сразу (отказ — SaveFailed / DriveLinkError
 * BAD), скачивание и проверка — фоном.
 */
export async function startDriveLinkAttach(deps: Deps, userId: string, p: Place, ref: PublicDriveRef): Promise<WaczAttachView> {
  sweep();
  const linkUrl = await linkOf(deps, userId, p);
  const running = [...jobs.values()].filter((j) => j.state === 'running');
  if (running.length >= MAX_RUNNING || running.filter((j) => j.userId === userId).length >= MAX_PER_USER) throw new SaveFailed('WACZ_ATTACH_BUSY');
  const job: LinkJob = {
    id: newId(), state: 'running', bytes: 0, total: null, error: null, archiveId: null, userId, ctrl: new AbortController(), finishedAt: null,
  };
  jobs.set(job.id, job);
  void (async () => {
    // Всё в try: отказ на любом шаге (каталог для временных файлов переполнен) — неудача задания, а не
    // необработанное отклонение, на котором сервер останавливается.
    let dir: string | null = null;
    try {
      dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
      const path = join(dir, 'link.wacz');
      const got = await downloadPublicDrive(ref, path, WACZ_ATTACH_MAX_BYTES, job.ctrl.signal, (bytes, total) => {
        job.bytes = bytes;
        job.total = total;
      });
      const info = await inspectWacz(path);
      const user = await deps.users.get(userId);
      const archiveId = newId();
      const record = recordOf(userId, user?.displayName, linkUrl, info, 'drive-link', {
        publicDriveId: ref.id, ...(ref.resourceKey ? { publicDriveKey: ref.resourceKey } : {}), size: got.size, sha256: got.sha256,
      }, archiveId);
      // Файл чужой и остаётся на Диске владельца ссылки: убирать при неудаче нечего.
      job.archiveId = await attachRecord(deps, { userId, ...p, linkUrl }, record, async () => {}, job.ctrl.signal);
      job.state = 'done';
    } catch (e) {
      job.state = 'failed';
      job.error = job.ctrl.signal.aborted ? 'ARCHIVE_CANCELLED' : attachErrorCode(e);
      const detail = (e as { detail?: string }).detail;
      console.warn(`wacz: подключение по ссылке Диска не удалось: ${(e as Error).message}${detail ? ` — ${detail}` : ''}`);
    } finally {
      job.finishedAt = Date.now();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  })();
  return view(job);
}

// ---------- Из папки воркера ----------

/**
 * Начать подключение файла из папки своего воркера; права, ссылка, воркер (свой, на связи) и путь проверяются сразу
 * (отказ — SaveFailed / WorkerFilesError), проверка самого файла — фоном.
 */
export async function startWorkerAttach(deps: Deps, userId: string, p: Place, src: { workerId: string; path: string }): Promise<WaczAttachView> {
  sweep();
  const linkUrl = await linkOf(deps, userId, p);
  // Файлы своей подпапки сайт удаляет вместе с записью, которая их сохранила: вторая ссылка на такой файл осталась бы без него.
  if (!isWorkerPath(src.path) || !/\.wacz$/i.test(src.path) || inWorkerStore(src.path)) throw new WorkerFilesError('WORKER_PATH_BAD');
  const worker = await fileWorker(deps, userId, src.workerId);
  const running = [...jobs.values()].filter((j) => j.state === 'running');
  if (running.length >= MAX_RUNNING || running.filter((j) => j.userId === userId).length >= MAX_PER_USER) throw new SaveFailed('WACZ_ATTACH_BUSY');
  const job: LinkJob = {
    id: newId(), state: 'running', bytes: 0, total: null, error: null, archiveId: null, userId, ctrl: new AbortController(), finishedAt: null,
  };
  jobs.set(job.id, job);
  void (async () => {
    const signal = job.ctrl.signal;
    try {
      const first = await statFile(worker, src.path, false, signal);
      if (first.size > WORKER_WACZ_MAX_BYTES) throw new SaveFailed('WORKER_WACZ_SIZE');
      job.total = first.size;
      // sha256 считает воркер (читает файл целиком у себя) — через туннель файл не идёт.
      const st = await statFile(worker, src.path, true, signal);
      if (st.size !== first.size || st.mtime !== first.mtime) throw new WorkerFilesError('WORKER_FILE_CHANGED');
      const info = await inspectWaczSource(rangeSource(st.size, (r) => openWorkerFile(worker, src.path, st.size, r, signal)));
      job.bytes = st.size;
      const user = await deps.users.get(userId);
      const archiveId = newId();
      const record = recordOf(userId, user?.displayName, linkUrl, info, 'worker', {
        workerId: worker.id, workerPath: src.path, workerName: worker.name.slice(0, 64), size: st.size, sha256: st.sha256!,
      }, archiveId);
      // Файл пользователя остаётся в его папке: убирать при неудаче нечего.
      job.archiveId = await attachRecord(deps, { userId, ...p, linkUrl }, record, async () => {}, signal);
      job.state = 'done';
    } catch (e) {
      job.state = 'failed';
      job.error = signal.aborted ? 'ARCHIVE_CANCELLED' : attachErrorCode(e);
      const detail = (e as { detail?: string }).detail;
      console.warn(`wacz: подключение из папки воркера не удалось: ${(e as Error).message}${detail ? ` — ${detail}` : ''}`);
    } finally {
      job.finishedAt = Date.now();
    }
  })();
  return view(job);
}

/**
 * Запуск сервера: временные каталоги скачиваний, оставшиеся после падения или kill (в каждом до гигабайта). Только
 * старше суток — рядом может работать другой экземпляр сервера.
 */
export async function sweepAttachTemp() {
  const root = tmpdir();
  const old = Date.now() - 24 * 3600_000;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const path = join(root, name);
    const st = await stat(path).catch(() => null);
    if (st?.isDirectory() && st.mtimeMs < old) await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

/** Состояние подключения — только тому, кто его начал. */
export function driveLinkAttachJob(userId: string, id: string): WaczAttachView | null {
  const j = jobs.get(id);
  return j && j.userId === userId ? view(j) : null;
}

export function cancelDriveLinkAttach(userId: string, id: string) {
  const j = jobs.get(id);
  if (j && j.userId === userId && j.state === 'running') j.ctrl.abort();
}

/** Остановка сервера: скачивания прерываются. */
export function stopDriveLinkAttach() {
  for (const j of jobs.values()) if (j.state === 'running') j.ctrl.abort();
}
