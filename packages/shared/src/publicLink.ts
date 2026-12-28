import { z } from 'zod';
import { serverMediaRef } from './media.ts';

// Публичный доступ: досье, расследование или список открыты без входа по ссылке /p/<токен>. Токен случайный, живёт,
// пока включён публичный режим; id объекта ссылка не раскрывает и по нему публичный объект не открыть.

export const PublicToken = z.string().regex(/^[\w-]{32,64}$/);

/** Адрес публичной страницы на сайте. */
export const publicPath = (token: string) => `/p/${token}`;

/** Маршрут медиафайлов публичного досье из хранилища сервера: GET <путь>/<токен>/<файл>. */
export const PUBLIC_MEDIA_PATH = '/user-files/public';
const PUBLIC_MEDIA_RE = /^\/user-files\/public\/[\w-]{32,64}\/[\w-]{1,64}$/;

/** Адрес медиафайла для публичной страницы: файл хранилища сервера — через токен, остальные адреса — как есть. */
export function publicMediaUrl(url: string, token: string): string {
  const ref = serverMediaRef(url);
  return ref ? `${PUBLIC_MEDIA_PATH}/${token}/${ref.fileId}` : url;
}

/** Файл отдаёт сервер сайта: из досье (serverMediaRef) или с публичной страницы. В элементах досье второй не хранится. */
export const isServerFileUrl = (url: string) => serverMediaRef(url) !== null || PUBLIC_MEDIA_RE.test(url);

/** Больше строк / ячеек списка в PDF не входит: дальше отчёт — сотни страниц и минуты вёрстки. */
export const LIST_PDF_MAX_ROWS = 2000;
export const LIST_PDF_MAX_CELLS = 16_000;
/** Сколько строк списка с таким числом колонок войдёт в PDF. */
export const listPdfRows = (columns: number) => Math.min(LIST_PDF_MAX_ROWS, Math.floor(LIST_PDF_MAX_CELLS / Math.max(1, columns)));
