import type { Content } from 'pdfmake/interfaces';

// Оценка высоты содержимого до вёрстки. Неразрывный блок или неделимую строку таблицы выше страницы pdfmake не
// размещает, а молча теряет, поэтому «не делить» разрешается только тому, что заведомо короче половины страницы.

/** Ширина текста на странице, pt: A4 без полей (книжная ориентация; альбомная шире — оценка с запасом). */
export const PAGE_WIDTH = 515;
/** Половина самой низкой страницы (альбомная A4 — около 37 строк основного текста). */
const FIT_LINES = 18;
/** Средняя ширина знака основного текста, pt — с запасом на прописные. */
const CHAR_WIDTH = 6;

/** Сколько строк займёт содержимое в колонке такой ширины. Картинки не считаются: их размер задан и меньше страницы. */
export function lineCount(c: unknown, width = PAGE_WIDTH): number {
  if (c === null || c === undefined) return 0;
  if (typeof c === 'string' || typeof c === 'number') return textLines(String(c), width);
  if (Array.isArray(c)) return c.reduce<number>((n, x) => n + lineCount(x, width), 0);
  const o = c as Record<string, unknown>;
  if ('text' in o) return textLines(flat(o.text), width * Math.min(1, 9.5 / (Number(o.fontSize) || 9.5)));
  if (o.stack) return lineCount(o.stack, width);
  if (o.ul || o.ol) return lineCount(o.ul ?? o.ol, width - 15);
  if (Array.isArray(o.columns)) {
    const widths = columnWidths((o.columns as { width?: unknown }[]).map((x) => x?.width), width);
    return Math.max(0, ...o.columns.map((x, i) => lineCount(x, widths[i]!)));
  }
  const table = o.table as { widths?: unknown[]; body: unknown[][] } | undefined;
  if (table) return table.body.reduce((n, row) => n + rowLines(row, columnWidths(table.widths ?? row.map(() => '*'), width)), 0);
  return 0;
}

/** Поместится ли содержимое в половину страницы: только такое можно объявлять неразрывным. */
export const fits = (c: Content | Content[], width = PAGE_WIDTH) => lineCount(c, width) <= FIT_LINES;

/** Все ли строки таблицы можно не делить между страницами. */
export function rowsFit(rows: unknown[][], widths: unknown[], width = PAGE_WIDTH): boolean {
  const w = columnWidths(widths, width);
  return rows.every((row) => rowLines(row, w) <= FIT_LINES);
}

const rowLines = (row: unknown[], widths: number[]) => Math.max(1, ...row.map((cell, i) => lineCount(cell, widths[i] ?? widths[0]!)));

function columnWidths(widths: unknown[], total: number): number[] {
  const fixed = widths.reduce<number>((n, w) => n + (typeof w === 'number' ? w : 0), 0);
  const rest = Math.max(30, (total - fixed) / Math.max(1, widths.filter((w) => typeof w !== 'number').length));
  return widths.map((w) => (typeof w === 'number' ? w : rest));
}

const flat = (t: unknown): string =>
  Array.isArray(t) ? t.map(flat).join('') : t && typeof t === 'object' ? flat((t as { text?: unknown }).text) : t === null || t === undefined ? '' : String(t);

function textLines(text: string, width: number): number {
  const perLine = Math.max(4, Math.floor(width / CHAR_WIDTH));
  return text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / perLine)), 0);
}
