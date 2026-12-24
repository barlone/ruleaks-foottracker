import { LIST_MAX_ROWS, parseDelimited } from '@ft/shared';
import type { XlsxSheet } from './xlsxRead.ts';

// Чтение CSV (и любой таблицы текстом с разделителем) в браузере — для импорта в список. Кодировку и разделитель файл
// о себе не сообщает: они угадываются по содержимому, а пользователь поправляет их, глядя на первые строки
// (CsvSettings.tsx). Итог — такой же «лист», как у книги Excel (xlsxRead.ts), и дальше импорт у них общий.

/** Кодировки, из которых можно выбрать: имя для TextDecoder и подпись. */
export const CSV_ENCODINGS = [
  { key: 'utf-8', label: 'UTF-8' },
  { key: 'windows-1251', label: 'Windows-1251' },
  { key: 'ibm866', label: 'DOS (CP866)' },
  { key: 'koi8-u', label: 'KOI8-U / KOI8-R' },
  { key: 'utf-16le', label: 'UTF-16 LE' },
  { key: 'utf-16be', label: 'UTF-16 BE' },
  { key: 'windows-1252', label: 'Windows-1252' },
] as const;
export type CsvEncoding = (typeof CSV_ENCODINGS)[number]['key'];

/** Обычные разделители; порядок — и предпочтение при равных шансах: запятая чаще прочих бывает внутри значений. */
export const CSV_DELIMITERS = [
  { key: '\t', label: 'табуляция' },
  { key: ';', label: 'точка с запятой ;' },
  { key: '|', label: 'вертикальная черта |' },
  { key: ',', label: 'запятая ,' },
] as const;

/** Разделителем не может быть кавычка (ею выделяют значения) и конец строки. */
export const goodDelimiter = (d: string) => d.length === 1 && !/["\r\n]/.test(d);

export const CSV_PREVIEW_ROWS = 100;
const MAX_COLS = 200;
/** Столько байт хватает, чтобы угадать кодировку и показать первые строки: 30 МБ на каждую смену настройки не разбираются. */
const SAMPLE = 1024 * 1024;
/** Строк за один заход разбора; между заходами — перерыв, чтобы вкладка не замирала. */
const PORTION = 5000;

/** Самые частые буквы русского и украинского текста: по ним видно, что однобайтовая кодировка выбрана верно. */
const FREQUENT = new Set('оеаинтсрвліОЕАИНТСРВЛІ'); // i18n-ignore

/** Насколько текст похож на кириллицу: частые буквы — за, псевдографика и знаки посреди слов, скачки регистра — против. */
function cyrillicScore(text: string): number {
  let score = 0;
  let prev = '';
  for (const ch of text) {
    if (ch >= '\u0080') {
      if (!/[\u0400-\u04ff]/.test(ch)) score -= /[№«»–—’“”…\u00a0]/.test(ch) ? 0 : 3; // i18n-ignore
      else {
        if (FREQUENT.has(ch)) score += 1;
        // Строчная, а за ней прописная — в чужой кодировке сплошь и рядом, в тексте почти никогда.
        if (prev && prev !== prev.toUpperCase() && ch !== ch.toLowerCase()) score -= 2;
      }
    }
    prev = /[\u0400-\u04ff]/.test(ch) ? ch : '';
  }
  return score;
}

export function guessEncoding(bytes: Uint8Array): CsvEncoding {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  // UTF-16 без метки: у разделителей, цифр и концов строк один байт из двух — нулевой; в остальных кодировках нулей нет.
  const head = bytes.subarray(0, 4096);
  const zeros = [0, 0];
  head.forEach((b, i) => { if (b === 0) zeros[i % 2]!++; });
  if (zeros[0]! + zeros[1]! > 0) return zeros[1]! >= zeros[0]! ? 'utf-16le' : 'utf-16be';

  const first = bytes.findIndex((b) => b >= 0x80);
  if (first < 0) return 'utf-8';
  const sample = bytes.subarray(first, first + 65536);
  // stream: обрезанный концом образца символ — не ошибка. Единичный битый байт UTF-8 не отменяет.
  let bad = 0;
  let good = 0;
  for (const ch of new TextDecoder('utf-8').decode(sample, { stream: true })) {
    if (ch === '\ufffd') bad++;
    else if (ch >= '\u0080') good++;
  }
  if (bad * 10 <= good) return 'utf-8';
  let best: CsvEncoding = 'windows-1251';
  let top = -Infinity;
  for (const key of ['windows-1251', 'ibm866', 'koi8-u'] as const) {
    const score = cyrillicScore(new TextDecoder(key).decode(sample));
    if (score > top) [best, top] = [key, score];
  }
  return best;
}

/** Текст файла: концы строк — \n; первая строка «sep=;» (подсказка для Excel) — не данные, а разделитель. */
function decode(bytes: Uint8Array, encoding: CsvEncoding, whole: boolean): { text: string; sep: string | null } {
  const text = new TextDecoder(encoding).decode(bytes, { stream: !whole }).replace(/\r\n?/g, '\n');
  const sep = /^sep=([^"\n])(?:\n|$)/i.exec(text);
  return { text: sep ? text.slice(sep[0].length) : text, sep: sep?.[1] ?? null };
}

/** Разделитель, с которым у большинства первых строк одно и то же число колонок (больше одной). Не нашлось — «;». */
export function guessDelimiter(text: string): string {
  let best = ';';
  let top = 0;
  for (const { key } of CSV_DELIMITERS) {
    const widths = parseDelimited(text, key, { maxRows: 50 }).rows.filter((r) => r.some((v) => v.trim())).map((r) => r.length);
    const counts = new Map<number, number>();
    for (const w of widths) counts.set(w, (counts.get(w) ?? 0) + 1);
    const [width, n] = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0] ?? [1, 0];
    const share = width > 1 ? n / widths.length : 0;
    if (share > top) [best, top] = [key, share];
  }
  return best;
}

/** Строки файла → «лист»: пустые строки не берутся, ширина — по самой правой колонке с текстом. */
function toSheet(found: string[][], cut = false): XlsxSheet {
  const rows = found.filter((r) => r.some((v) => v.trim() !== ''));
  let width = 0;
  for (const r of rows) for (let i = r.length - 1; i >= width; i--) if (r[i]!.trim() !== '') width = i + 1;
  const truncated = cut || width > MAX_COLS;
  width = Math.min(width, MAX_COLS);
  return { name: 'CSV', width, rows: rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? '')), fills: new Map(), truncated };
}

export interface CsvPreview {
  /** Первые строки: до CSV_PREVIEW_ROWS и ещё одна — под заголовки. */
  sheet: XlsxSheet;
  delimiter: string;
  /** В показанных строках есть байты, которых в этой кодировке не бывает. */
  broken: boolean;
}

/** Начало файла с такими настройками; delimiter = null — угадать. */
export function previewCsv(bytes: Uint8Array, encoding: CsvEncoding, delimiter: string | null): CsvPreview {
  const need = CSV_PREVIEW_ROWS + 1;
  const read = (whole: boolean): CsvPreview => {
    const { text, sep } = decode(whole ? bytes : bytes.subarray(0, SAMPLE), encoding, whole);
    const d = delimiter ?? sep ?? guessDelimiter(text);
    // Запас — на пустые строки.
    const part = parseDelimited(text, d, { maxRows: need * 5 });
    // Последняя строка образца могла быть разрезана.
    const rows = !whole && part.next < 0 ? part.rows.slice(0, -1) : part.rows;
    const sheet = toSheet(rows);
    const shown = { ...sheet, rows: sheet.rows.slice(0, need) };
    return { sheet: shown, delimiter: d, broken: shown.rows.some((r) => r.some((v) => v.includes('\ufffd'))) };
  };
  if (bytes.length <= SAMPLE) return read(true);
  const part = read(false);
  return part.sheet.rows.length < need ? read(true) : part;
}

/** Весь файл с выбранными настройками. */
export async function readCsv(bytes: Uint8Array, encoding: CsvEncoding, delimiter: string, signal?: AbortSignal): Promise<XlsxSheet> {
  const { text } = decode(bytes, encoding, true);
  const rows: string[][] = [];
  let next = 0;
  // Одна строка сверх предела — заголовки: места в списке они не займут.
  while (next >= 0 && rows.length <= LIST_MAX_ROWS) {
    const part = parseDelimited(text, delimiter, { from: next, maxRows: Math.min(PORTION, LIST_MAX_ROWS + 1 - rows.length) });
    for (const r of part.rows) if (r.some((v) => v.trim() !== '')) rows.push(r);
    next = part.next;
    await new Promise((done) => setTimeout(done));
    signal?.throwIfAborted();
  }
  return toSheet(rows, next >= 0 && text.slice(next).trim() !== '');
}
