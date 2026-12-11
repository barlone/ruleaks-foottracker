// Ограничения на встроенные медиафайлы досье. Файлового хранилища пока нет: картинка лежит в самом элементе
// (data URL в jsonb), поэтому размер ограничен — иначе страница досье и экспорт раздуваются. Большие файлы
// пользователь держит у себя (Гугл-диск и т. п.) и кладёт в досье ссылку; внешние URL в лимит не входят.

/** Один медиафайл. */
export const MEDIA_FILE_MAX_BYTES = 1024 * 1024;
/** Все медиафайлы одного досье. */
export const DOSSIER_MEDIA_MAX_BYTES = 5 * 1024 * 1024;

/** Что принимает выбор файла в медиа досье: изображения и PDF. */
export const MEDIA_ACCEPT = 'image/*,application/pdf';

/** Встроенный файл медиа — только изображение или PDF (не HTML, не скрипт: файл открывается в интерфейсе сайта). */
export const MEDIA_DATA_URL_RE = /^data:(image\/[\w.+-]+|application\/pdf)[;,]/i;

/** Встроенный файл PDF (data URL). */
export const isPdfUrl = (url: string) => /^data:application\/pdf[;,]/i.test(url);

/** Медиафайл — документ PDF: встроенный или на Гугл-диске (format = pdf, открывается плеером Диска). */
export const isPdfMedia = (m: { url: string; format?: string }) => m.format === 'pdf' || isPdfUrl(m.url);

/** Наибольшая длина внешнего адреса медиафайла. */
export const MEDIA_URL_MAX = 2048;

/** Встроенный файл (data URL). Схема — без учёта регистра, как её читает браузер: DATA:… — тот же встроенный файл. */
export const isDataUrl = (url: string) => /^data:/i.test(url);

/**
 * Адрес медиафайла годится: встроенный файл — только картинка или PDF; внешний адрес — не длиннее MEDIA_URL_MAX и
 * без пробелов и управляющих символов. Браузер выбрасывает их из адреса, так что « data:…» или «da\tta:…» он открыл
 * бы как встроенный файл, а в лимиты медиа (mediaBytes) такой адрес не попал бы.
 */
export const mediaUrlOk = (url: string) =>
  isDataUrl(url) ? MEDIA_DATA_URL_RE.test(url) : url.length <= MEDIA_URL_MAX && !/[\s\u0000-\u001f\u007f]/.test(url);

/** Размер встроенного изображения (data URL) в байтах; внешняя ссылка — 0. */
export function mediaBytes(url: string): number {
  if (!isDataUrl(url)) return 0;
  const comma = url.indexOf(',');
  if (comma < 0) return 0;
  const body = url.slice(comma + 1);
  if (!/;base64$/i.test(url.slice(0, comma))) return body.length;
  const pad = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return Math.floor((body.length * 3) / 4) - pad;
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
