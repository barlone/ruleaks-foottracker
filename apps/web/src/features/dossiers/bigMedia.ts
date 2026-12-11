import { useEffect, useMemo, useState } from 'react';
import { MEDIA_FILE_MAX_BYTES, SERVER_MEDIA_MAX_BYTES, SERVER_MEDIA_PATH, SERVER_MEDIA_TYPES, type ArchiveStoreView } from '@ft/shared';
import { codeText } from '../../lib/errors.ts';
import { fmtBytes } from '../../lib/format.ts';
import { t } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';
import { useArchiveStorage } from './siteArchive.ts';

// Медиафайл больше лимита встраивания (MEDIA_FILE_MAX_BYTES): в самом досье ему не место — он загружается в хранилище
// сервера в счёт квоты пользователя (POST /user-files/media/<досье>), а в элемент досье идёт адрес файла.
// Загрузка — при сохранении формы, не при выборе файла: отменённое окно ничего на сервере не оставляет.

const ALLOWED: ReadonlySet<string> = new Set(Object.values(SERVER_MEDIA_TYPES));

/** Почему файл нельзя положить на сервер: denied — хранилища или квоты нет; null — можно. */
export type BigMediaProblem = 'denied' | 'type' | 'max' | 'quota' | null;

export function bigMediaProblem(f: Blob, store: ArchiveStoreView | null): BigMediaProblem {
  if (store?.state !== 'ok') return 'denied';
  if (!ALLOWED.has(f.type)) return 'type';
  if (f.size > SERVER_MEDIA_MAX_BYTES) return 'max';
  if (store.used + f.size > store.quota) return 'quota';
  return null;
}

/** Текст отказа (кроме denied — его каждая форма объясняет по-своему, советом про Гугл-диск). */
export function bigMediaText(why: Exclude<BigMediaProblem, null | 'denied'>, f: Blob, store: ArchiveStoreView | null): string {
  if (why === 'type') return t('Файлы больше {max} хранятся на сервере, а он принимает только JPEG, PNG, GIF, WebP и PDF', { max: fmtBytes(MEDIA_FILE_MAX_BYTES) });
  if (why === 'max') return t('Файл {size} — больше {max}: такие сервер не хранит. Держите его на своём Гугл-диске и вставьте ссылку', { size: fmtBytes(f.size), max: fmtBytes(SERVER_MEDIA_MAX_BYTES) });
  return t('Файл {size} не помещается в вашу квоту на сервере: свободно {free}', { size: fmtBytes(f.size), free: fmtBytes(Math.max(0, (store?.quota ?? 0) - (store?.used ?? 0))) });
}

/** Загрузка файла в хранилище сервера; ошибка — Error с готовым текстом. */
async function uploadMedia(dossierId: string, file: Blob): Promise<{ url: string; mime: string }> {
  let res: Response;
  try {
    res = await fetch(`${SERVER_MEDIA_PATH}/${encodeURIComponent(dossierId)}`, {
      method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' }, credentials: 'same-origin',
    });
  } catch {
    throw new Error(t('Файл не удалось загрузить на сервер — проверьте соединение'));
  }
  const body = (await res.json().catch(() => null)) as { url?: string; mime?: string; error?: string } | null;
  if (res.ok && body?.url && body.mime) return { url: body.url, mime: body.mime };
  // 413 без нашего ответа — отказ прокси перед сервером (ограничение размера тела запроса).
  throw new Error(body?.error ? codeText(body.error) : res.status === 413 ? codeText('MEDIA_SIZE') : t('Файл не удалось загрузить на сервер (HTTP {status})', { status: res.status }));
}

/** Большой файл формы медиа: выбранный файл, его предпросмотр и загрузка на сервер при сохранении. */
export function useBigMedia(dossierId: string) {
  const store = useArchiveStorage(true);
  const utils = trpc.useUtils();
  const [file, setFile] = useState<Blob | null>(null);
  const preview = useMemo(() => (file && file.type !== 'application/pdf' ? URL.createObjectURL(file) : null), [file]);
  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview);
  }, [preview]);
  return {
    store,
    file,
    set: setFile,
    /** Адрес blob: картинки для предпросмотра; у PDF — null. */
    preview,
    isPdf: file?.type === 'application/pdf',
    problem: (f: Blob) => bigMediaProblem(f, store),
    async upload(): Promise<{ url: string; pdf: boolean }> {
      const up = await uploadMedia(dossierId, file!);
      void utils.userStorage.status.invalidate();
      return { url: up.url, pdf: up.mime === 'application/pdf' };
    },
  };
}
