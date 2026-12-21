import type { ArchiveFormat, LinkArchive } from '@ft/shared';
import { DriveError, type ByteRange, type Deps } from '../ports.ts';
import { openPublicDrive } from './driveLink.ts';
import { openStored } from './store.ts';
import { WorkerFilesError, locateRecordFile, openWorkerFile, type WorkerFilesCode } from '../worker-files.ts';

// Файл сохранённого архива ссылки досье (LinkArchive) — откуда бы он ни читался: хранилище сервера (storeId),
// Google Диск того, кто снял (driveFileId), общедоступная ссылка чужого Диска (publicDriveId) или папка воркера того,
// кто подключил (workerId + workerPath, worker-files.ts). Права на досье проверяет вызывающий; здесь — только что файл
// есть и его размер совпадает с записью.

export interface RecordFile {
  size: number;
  sha256: string;
  /** Файл лежит у чужих и может смениться на другой того же размера (ссылка Диска): sha256 записи — не этого чтения. */
  mutable?: boolean;
  open(range?: ByteRange): Promise<NodeJS.ReadableStream>;
}

/** Почему файла из папки воркера нет — текст для читателя (код — missingCode). */
const WORKER_TEXT: Partial<Record<WorkerFilesCode, string>> = {
  WORKER_NOT_FOUND: 'Архив был в папке воркера, но этот воркер отвязан от сайта',
  WORKER_OFFLINE: 'Архив — на компьютере с воркером, а тот сейчас не на связи: откройте позже',
  WORKER_NO_DIR: 'Архив — в папке воркера, а папки сейчас нет (диск не подключён или папку сменили)',
  WORKER_FILE_NOT_FOUND: 'Файла архива нет в папке воркера: его удалили или убрали из папки',
  WORKER_FILE_CHANGED: 'Файл архива в папке воркера изменён — он не совпадает с подключённым',
  WORKER_FILES_BUSY: 'Воркер занят другими файлами — откройте архив чуть позже',
  WORKER_FILES_FAILED: 'Воркер не отдал файл архива — повторите позже',
};

/** Файла на воркере нет (а не «воркер сейчас не отвечает») — для кода ответа: 404 против 502. */
export const workerGone = (code: WorkerFilesCode) =>
  code === 'WORKER_NOT_FOUND' || code === 'WORKER_FILE_NOT_FOUND' || code === 'WORKER_FILE_CHANGED' || code === 'WORKER_NO_DIR';

/** Код ошибки (для tRPC) по тексту «файла нет» из openRecordFile. */
export function missingCode(text: string): string {
  return Object.entries(WORKER_TEXT).find(([, t]) => t === text)?.[0] ?? 'ARCHIVE_FILE_GONE';
}

/** Код HTTP по тексту «файла нет»: воркер сейчас не отвечает — 503 (повторить позже), иначе 404. */
export function missingStatus(text: string): 404 | 503 {
  const code = missingCode(text);
  return code.startsWith('WORKER_') && !workerGone(code as WorkerFilesCode) ? 503 : 404;
}

/** Файл записи в формате format; строка — почему его нет (текст для читателя). */
export async function openRecordFile(
  deps: Deps, record: LinkArchive, place: { dossierId: string; itemId: string }, format: ArchiveFormat,
): Promise<RecordFile | string> {
  const file = record.files.find((f) => f.format === format);
  if (!file) return 'Архива нет';
  if (file.storeId) {
    const stored = await openStored(deps, { storeId: file.storeId, ...place, size: file.size, sha256: file.sha256 });
    return stored ? { size: stored.size, sha256: file.sha256, open: async (r) => stored.open(r) } : 'Файла архива нет в хранилище сервера';
  }
  if (file.publicDriveId) {
    // Подключённый по общедоступной ссылке чужой Диск: размер сверяет openPublicDrive.
    const ref = { id: file.publicDriveId, resourceKey: file.publicDriveKey ?? null };
    return { size: file.size, sha256: file.sha256, mutable: true, open: (r) => openPublicDrive(ref, file.size, r) };
  }
  if (file.workerId && file.workerPath) {
    let found;
    try {
      found = await locateRecordFile(deps, record.by, { workerId: file.workerId, workerPath: file.workerPath, size: file.size, sha256: file.sha256 });
    } catch (e) {
      if (e instanceof WorkerFilesError) return WORKER_TEXT[e.code] ?? 'Воркер не отдал файл архива — повторите позже';
      throw e;
    }
    const { worker, path } = found;
    return { size: file.size, sha256: file.sha256, open: (r) => openWorkerFile(worker, path, file.size, r) };
  }
  if (!deps.drive || !file.driveFileId) return 'Архива нет';
  const drive = deps.drive;
  const ref = { ...place, fileId: file.driveFileId };
  return {
    size: file.size,
    sha256: file.sha256,
    open: async (r) => {
      const got = await drive.open(record.by, ref, r);
      if (got.size && got.size !== file.size) throw new DriveError('CHANGED', 'размер файла на Диске изменился');
      return got.body;
    },
  };
}
