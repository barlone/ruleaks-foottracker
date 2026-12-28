import { isServerFileUrl } from './publicLink.ts';

// Ограничения на встроенные медиафайлы досье. Небольшая картинка лежит в самом элементе (data URL в jsonb), поэтому
// её размер ограничен — иначе страница досье и экспорт раздуваются. Файл больше лимита уходит в хранилище сервера
// ([userstorage] store-dir) в счёт квоты пользователя — тогда в элементе адрес /user-files/media/<досье>/<файл>;
// без квоты пользователь держит большие файлы у себя (Гугл-диск и т. п.) и кладёт в досье ссылку. Внешние URL и
// файлы хранилища в лимит встроенных не входят.

/** Один медиафайл. */
export const MEDIA_FILE_MAX_BYTES = 1024 * 1024;
/** Все медиафайлы одного досье. */
export const DOSSIER_MEDIA_MAX_BYTES = 5 * 1024 * 1024;

/** Самый большой медиафайл, который принимает хранилище сервера. */
export const SERVER_MEDIA_MAX_BYTES = 25 * 1024 * 1024;

/** Типы медиафайлов, которые принимает хранилище сервера (по содержимому файла): расширение → тип. */
export const SERVER_MEDIA_TYPES = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' } as const;
export type ServerMediaExt = keyof typeof SERVER_MEDIA_TYPES;

/** Маршрут медиафайлов в хранилище сервера: POST <путь>/<досье> — загрузка, GET <путь>/<досье>/<файл> — чтение. */
export const SERVER_MEDIA_PATH = '/user-files/media';

const SERVER_MEDIA_RE = /^\/user-files\/media\/([\w-]{1,64})\/([\w-]{1,64})$/;

/** Адрес медиафайла в хранилище сервера. */
export const serverMediaUrl = (dossierId: string, fileId: string) => `${SERVER_MEDIA_PATH}/${dossierId}/${fileId}`;

/** Медиафайл лежит в хранилище сервера: досье и файл из его адреса; иначе null. */
export function serverMediaRef(url: string): { dossierId: string; fileId: string } | null {
  const m = SERVER_MEDIA_RE.exec(url);
  return m ? { dossierId: m[1]!, fileId: m[2]! } : null;
}

/** Что принимает выбор файла в медиа досье: изображения и PDF. */
export const MEDIA_ACCEPT = 'image/*,application/pdf';

/** Встроенный файл медиа — только изображение или PDF (не HTML, не скрипт: файл открывается в интерфейсе сайта). */
export const MEDIA_DATA_URL_RE = /^data:(image\/[\w.+-]+|application\/pdf)[;,]/i;

/** Встроенный файл PDF (data URL). */
export const isPdfUrl = (url: string) => /^data:application\/pdf[;,]/i.test(url);

/** Медиафайл — документ PDF: встроенный, в хранилище сервера или на Гугл-диске (format = pdf, открывается плеером Диска). */
export const isPdfMedia = (m: { url: string; format?: string }) => m.format === 'pdf' || isPdfUrl(m.url);

/**
 * PDF, который открывает просмотрщик браузера, а картинкой не показать: встроенный (data URL) или лежащий в
 * хранилище сервера. У PDF с Гугл-диска в url миниатюра, а открывает его плеер Диска (embedUrl).
 */
export const isLocalPdf = (m: { url: string; format?: string }) => isPdfUrl(m.url) || (m.format === 'pdf' && isServerFileUrl(m.url));

/** Наибольшая длина внешнего адреса медиафайла. */
export const MEDIA_URL_MAX = 2048;

/** Встроенный файл (data URL). Схема — без учёта регистра, как её читает браузер: DATA:… — тот же встроенный файл. */
export const isDataUrl = (url: string) => /^data:/i.test(url);

/**
 * Адрес медиафайла годится: встроенный файл — только картинка или PDF; внешний адрес — не длиннее MEDIA_URL_MAX и
 * без пробелов и управляющих символов. Браузер выбрасывает их из адреса, так что « data:…» или «da\tta:…» он открыл
 * бы как встроенный файл, а в лимиты медиа (mediaBytes) такой адрес не попал бы.
 */
export function mediaUrlOk(url: string): boolean {
  if (isDataUrl(url)) return MEDIA_DATA_URL_RE.test(url) && url.includes(',');
  if (serverMediaRef(url)) return true;
  if (url.length > MEDIA_URL_MAX || !/^https:\/\//i.test(url) || /[\s\\\u0000-\u001f\u007f]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return !!parsed.hostname && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Размер встроенного изображения (data URL) в байтах; внешняя ссылка — 0. */
export function mediaBytes(url: string): number {
  if (!isDataUrl(url)) return 0;
  const comma = url.indexOf(',');
  if (comma < 0) return 0;
  const body = url.slice(comma + 1);
  if (!/;base64$/i.test(url.slice(0, comma))) return new TextEncoder().encode(body).length;
  const pad = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((body.length * 3) / 4) - pad);
}

type WithImages = { type: string; url?: string; thumbUrl?: string; shots?: readonly { url: string }[] };

/** Встроенные изображения элемента досье: сам медиафайл (и его миниатюра) или снимки страницы у ссылки. */
export function itemImages(i: WithImages): string[] {
  if (i.type === 'media') return [i.url, i.thumbUrl].filter((u): u is string => !!u);
  if (i.type === 'link') return (i.shots ?? []).map((s) => s.url);
  return [];
}

/** Сколько байт медиа уже лежит в досье (только встроенные изображения: медиафайлы и снимки страниц у ссылок). */
export function dossierMediaBytes(items: readonly WithImages[]): number {
  let total = 0;
  for (const i of items) for (const url of itemImages(i)) total += mediaBytes(url);
  return total;
}

/** «1,2 МБ», «340 КБ». */
export function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1).replace('.', ',').replace(',0', '')} ГБ`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',').replace(',0', '')} МБ`;
  if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
  return `${n} Б`;
}
