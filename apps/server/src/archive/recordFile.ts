import type { ArchiveFormat, LinkArchive } from '@ft/shared';
import { DriveError, type ByteRange, type Deps } from '../ports.ts';
import { openPublicDrive } from './driveLink.ts';
import { openStored } from './store.ts';

// Файл сохранённого архива ссылки досье (LinkArchive) — откуда бы он ни читался: хранилище сервера (storeId),
// Google Диск того, кто снял (driveFileId), или общедоступная ссылка чужого Диска (publicDriveId). Права на досье
// проверяет вызывающий; здесь — только что файл есть и его размер совпадает с записью.

export interface RecordFile {
  size: number;
  sha256: string;
  open(range?: ByteRange): Promise<NodeJS.ReadableStream>;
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
    return { size: file.size, sha256: file.sha256, open: (r) => openPublicDrive(ref, file.size, r) };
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
