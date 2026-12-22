import { newId, type ArchiveChannelRef, type ArchiveFormat, type LinkArchive, type LinkArchiveFile } from '@ft/shared';
import { CommitUnknown } from '../adapters/postgres/db.ts';
import { can } from '../authz.ts';
import { VersionConflict, DriveError, StoreRefused, type ArchiveFile, type Deps } from '../ports.ts';
import { ARCHIVE_MIME, archiveFileName } from './names.ts';
import { StoreOff, dropStored, storeFiles } from './store.ts';
import { WorkerFilesError, deleteWorkerFile, dropWorkerSaved, fileWorker, holdWorkerPaths, putWorkerFile, workerStorePath } from '../worker-files.ts';

// Сохранение готового архива — на Google Диск того, кто его снял, в хранилище сервера (в счёт его квоты) или в папку
// файлов его воркера (подпапка dsStalker, worker-files.ts) — и запись LinkArchive в ссылку досье.
// Права проверяются заново: за время захвата пользователя могли лишить доступа, а ссылку — удалить.
// Файлы, оставшиеся без записи в досье (ссылка удалена во время сохранения), убираются: с Диска — в корзину,
// из хранилища сервера — совсем.

export class SaveFailed extends Error {}

/** Где хранится сохранённый архив. */
export type SaveTarget = 'drive' | 'server' | 'worker';

export interface SaveInput {
  userId: string;
  dossierId: string;
  itemId: string;
  url: string;
  at: string;
  /** Канал выхода службы, через который снята страница. */
  channel: ArchiveChannelRef | null;
  files: Array<{ format: ArchiveFormat; file: ArchiveFile; sha256: string }>;
  /** target = worker: воркер того, кто снял (свой, с папкой файлов, на связи). */
  workerId?: string | null;
}

/** Код ошибки сохранения для задания (тексты — apps/web/src/lib/errors.ts). */
export function saveErrorCode(e: unknown, target: SaveTarget): string {
  if (e instanceof SaveFailed) return e.message;
  if (e instanceof StoreRefused || e instanceof StoreOff || e instanceof WorkerFilesError) return e.message;
  if (e instanceof DriveError) {
    return { NOT_CONNECTED: 'DRIVE_NOT_CONNECTED', REVOKED: 'DRIVE_REVOKED', SCOPE: 'DRIVE_SCOPE' }[e.code as string] ?? 'DRIVE_FAILED';
  }
  return target === 'server' ? 'STORE_FAILED' : target === 'worker' ? 'WORKER_FILES_FAILED' : 'DRIVE_FAILED';
}

/** Сколько записей об архивах хранит одна ссылка. */
const MAX_ARCHIVES = 50;

/** id файлов записи в хранилище сервера. */
export const storeIdsOf = (a: LinkArchive) => a.files.flatMap((f) => (f.storeId ? [f.storeId] : []));
/** id файлов записи на Google Диске. */
export const driveIdsOf = (a: LinkArchive) => a.files.flatMap((f) => (f.driveFileId ? [f.driveFileId] : []));

export async function saveArchive(deps: Deps, target: SaveTarget, s: SaveInput, signal: AbortSignal): Promise<string> {
  const drive = deps.drive;
  if (target === 'drive' && !drive) throw new SaveFailed('ARCHIVE_DISABLED');
  const d = await deps.dossiers.get(s.dossierId);
  if (!d || !can(s.userId, 'edit', d)) throw new SaveFailed('NO_RIGHTS');
  if (!d.items.some((i) => i.id === s.itemId && i.type === 'link')) throw new SaveFailed('ARCHIVE_LINK_GONE');

  const user = await deps.users.get(s.userId);
  const archiveId = newId();
  const uploads = s.files.map((f) => ({
    format: f.format, name: archiveFileName(s.url, s.at, f.format), mime: ARCHIVE_MIME[f.format], size: f.file.size, sha256: f.sha256, open: () => f.file.open(),
  }));
  let ids: string[];
  if (target === 'worker') {
    if (!s.workerId) throw new SaveFailed('WORKER_NOT_FOUND');
    const worker = await fileWorker(deps, s.userId, s.workerId);
    const paths = uploads.map((u) => workerStorePath({ dossierId: d.id, itemId: s.itemId, archiveId }, u.format));
    const record: LinkArchive = {
      id: archiveId, at: s.at, url: s.url, by: s.userId, byName: user?.displayName, storage: 'worker',
      files: uploads.map((u, i) => ({
        format: u.format, workerId: worker.id, workerPath: paths[i]!, workerName: worker.name.slice(0, 64), workerSaved: true as const,
        name: u.name, size: u.size, sha256: u.sha256,
      })),
      ...(s.channel ? { channel: { name: s.channel.name, label: s.channel.label } } : {}),
    };
    const release = holdWorkerPaths(paths);
    const put: string[] = [];
    const undo = () => Promise.allSettled(put.map((p) => deleteWorkerFile(worker, p)));
    try {
      try {
        for (const [i, u] of uploads.entries()) {
          await putWorkerFile(worker, paths[i]!, { size: u.size, sha256: u.sha256, open: () => u.open() }, signal);
          put.push(paths[i]!);
        }
      } catch (e) {
        await undo();
        throw e;
      }
      return await attachRecord(deps, { userId: s.userId, dossierId: d.id, itemId: s.itemId, linkUrl: s.url }, record, undo, signal);
    } finally {
      release();
    }
  }
  if (target === 'server') {
    ids = await storeFiles(deps, s.userId, { dossierId: d.id, itemId: s.itemId, archiveId }, uploads, signal);
  } else {
    try {
      ids = await drive!.upload(s.userId, { dossierId: d.id, dossierTitle: d.title, itemId: s.itemId }, uploads, signal);
    } catch (e) {
      // Доступ отозван в аккаунте Google — подключение больше не годится.
      if (e instanceof DriveError && e.code === 'REVOKED') await deps.driveAccounts.remove(s.userId);
      throw e;
    }
  }
  /** Убрать только что сохранённое: записать в досье не вышло. */
  const undo = () => (target === 'server' ? dropStored(deps, ids) : drive!.trash(s.userId, ids));

  const record: LinkArchive = {
    id: archiveId,
    at: s.at,
    url: s.url,
    by: s.userId,
    byName: user?.displayName,
    storage: target,
    files: uploads.map((u, i) => ({
      format: u.format, ...(target === 'server' ? { storeId: ids[i]! } : { driveFileId: ids[i]! }), name: u.name, size: u.size, sha256: u.sha256,
    })),
    ...(s.channel ? { channel: { name: s.channel.name, label: s.channel.label } } : {}),
  };
  return attachRecord(deps, { userId: s.userId, dossierId: d.id, itemId: s.itemId, linkUrl: s.url }, record, undo, signal);
}

/**
 * Записать LinkArchive в ссылку досье (снятый службой архив или подключённый готовый WACZ). Права и сама ссылка
 * (с тем же адресом linkUrl) проверяются в транзакции заново. Не вышло — undo убирает уже сохранённые файлы.
 * Записей больше MAX_ARCHIVES — старые вытесняются вместе с их файлами в хранилище сервера и своими файлами на Диске.
 */
export async function attachRecord(
  deps: Deps, s: { userId: string; dossierId: string; itemId: string; linkUrl: string }, record: LinkArchive, undo: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const attach = () => deps.atomic({ kind: 'item', id: s.dossierId }, async (tx) => {
    const fresh = await tx.dossiers.get(s.dossierId);
    if (!fresh || !can(s.userId, 'edit', fresh)) throw new SaveFailed('NO_RIGHTS');
    const item = fresh.items.find((i) => i.id === s.itemId);
    if (item?.type !== 'link' || item.url !== s.linkUrl) throw new SaveFailed('ARCHIVE_LINK_GONE');
    const next = [...(item.archives ?? []), record];
    await tx.dossiers.updateItem(fresh.id, { ...item, archives: next.slice(-MAX_ARCHIVES) });
    return next;
  });
  let all: LinkArchive[];
  try {
    // В памяти конкурирующая запись прерывает транзакцию. Повторно читаем ссылку без второй загрузки.
    signal?.throwIfAborted();
    all = await attach().catch((e) => {
      if (e instanceof VersionConflict) return attach();
      throw e;
    });
  } catch (e) {
    if (e instanceof CommitUnknown) {
      // Отсутствие ответа на COMMIT ещё не означает откат. Дождаться блокировки и сверить id операции.
      const exists = await deps.atomic({ kind: 'item', id: s.dossierId }, async (tx) =>
        (await tx.dossiers.get(s.dossierId))?.items.some((i) => i.type === 'link' && i.archives?.some((a) => a.id === record.id)));
      if (exists) return record.id;
    }
    await undo().catch((err) => console.warn('archive: cleanup failed', err));
    throw e;
  }
  // Вытесненные записи. Файлы в хранилище сервера убираются всегда (иначе занимали бы квоту без записи в досье);
  // с Диска — только свои: чужие лежат на Диске другого пользователя и остаются ему. Файлы по ссылке чужого Диска
  // (drive-link) не трогаются никогда.
  const gone = all.slice(0, Math.max(0, all.length - MAX_ARCHIVES));
  await dropStored(deps, gone.flatMap(storeIdsOf)).catch((e: unknown) => console.warn(`хранилище архивов: вытесненные архивы не убраны: ${(e as Error).message}`));
  const mine = gone.filter((a) => a.by === s.userId).flatMap(driveIdsOf);
  if (mine.length && deps.drive) await deps.drive.trash(s.userId, mine).catch((e: unknown) => console.warn(`drive: вытесненные архивы не убраны: ${(e as Error).message}`));
  // У воркера — файлы, сохранённые сайтом (чей бы воркер ни был: без записи они не нужны никому). Не вышло — сверка.
  await dropWorkerSaved(deps, gone);
  return record.id;
}

/**
 * Добавить файл в существующую запись архива (PDF, сделанный из её WACZ). В транзакции заново: права, ссылка, запись и
 * что файла этого формата в ней ещё нет (WACZ_PDF_EXISTS — его успел добавить кто-то другой). Не вышло — undo.
 */
export async function addRecordFile(
  deps: Deps, s: { userId: string; dossierId: string; itemId: string; archiveId: string }, file: LinkArchiveFile, undo: () => Promise<unknown>,
): Promise<void> {
  const add = () => deps.atomic({ kind: 'item', id: s.dossierId }, async (tx) => {
    const fresh = await tx.dossiers.get(s.dossierId);
    if (!fresh || !can(s.userId, 'edit', fresh)) throw new SaveFailed('NO_RIGHTS');
    const item = fresh.items.find((i) => i.id === s.itemId);
    if (item?.type !== 'link') throw new SaveFailed('ARCHIVE_LINK_GONE');
    const record = item.archives?.find((a) => a.id === s.archiveId);
    if (!record) throw new SaveFailed('ARCHIVE_RECORD_GONE');
    if (record.files.some((f) => f.format === file.format)) throw new SaveFailed('WACZ_PDF_EXISTS');
    const archives = item.archives!.map((a) => (a.id === s.archiveId ? { ...a, files: [...a.files, file] } : a));
    await tx.dossiers.updateItem(fresh.id, { ...item, archives });
  });
  try {
    await add().catch((e) => {
      if (e instanceof VersionConflict) return add();
      throw e;
    });
  } catch (e) {
    if (e instanceof CommitUnknown) {
      const exists = await deps.atomic({ kind: 'item', id: s.dossierId }, async (tx) =>
        (await tx.dossiers.get(s.dossierId))?.items.some((i) => i.type === 'link' && i.archives?.some((a) => a.id === s.archiveId
          && a.files.some((f) => f.format === file.format && f.sha256 === file.sha256))));
      if (exists) return;
    }
    await undo().catch((err) => console.warn('archive: cleanup failed', err));
    throw e;
  }
}
