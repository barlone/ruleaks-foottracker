import { ATTR_TYPES, LEAK_FIELDS, LIST_AUX_TYPES, listCellCut, listCellInvalid, listFillKey, listFillable, listColumnTitle, newId, parseListCell, type ListColumn } from '@ft/shared';
import { t } from '../../lib/i18n.ts';
import { columnTitle } from './lists.ts';
import { colLetter, type XlsxSheet } from './xlsxRead.ts';

// Импорт листа Excel в список: колонки файла, их сопоставление колонкам списка и строки, которые получатся.

/** Куда идёт колонка файла: никуда, в колонку списка (col:<id>) или в новую колонку такого типа (new:<тип>). */
export type ImportTarget = 'skip' | `col:${string}` | `new:${string}`;

export interface FileColumn {
  index: number;
  /** Буква колонки в Excel. */
  letter: string;
  /** Заголовок из первой строки; '' — заголовков нет или ячейка пустая. */
  header: string;
  /** Первые разные значения — чтобы понять, что в колонке. */
  samples: string[];
  /** Первые разные цвета заливки (экспорт списка так записывает цветовую метку). */
  fills: string[];
  /** Сколько строк данных с текстом. */
  filled: number;
}

const SAMPLES = 3;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Первая строка похожа на заголовки: под ней есть данные, а в ней самой — слова, а не числа (пустые не в счёт). */
export function guessHeader(sheet: XlsxSheet): boolean {
  const first = sheet.rows[0]?.filter((v) => v.trim() !== '');
  if (!first?.length || sheet.rows.length < 2) return false;
  return first.every((v) => !/^[\d\s+().,:/#-]+$/.test(v));
}

export function fileColumns(sheet: XlsxSheet, hasHeader: boolean): FileColumn[] {
  const from = hasHeader ? 1 : 0;
  return Array.from({ length: sheet.width }, (_, index) => {
    const samples: string[] = [];
    const fills: string[] = [];
    let filled = 0;
    for (let r = from; r < sheet.rows.length; r++) {
      const v = sheet.rows[r]![index]!.trim();
      if (v) {
        filled++;
        if (samples.length < SAMPLES && !samples.includes(v)) samples.push(v);
      }
      const fill = sheet.fills.get(`${r}:${index}`);
      if (fill && fills.length < SAMPLES && !fills.includes(fill)) fills.push(fill);
    }
    return { index, letter: colLetter(index), header: hasHeader ? sheet.rows[0]![index]!.trim() : '', samples, fills, filled };
  });
}

/** Тип колонки по заголовку: совпал с подписью типа (русской или на языке интерфейса) — этот тип, иначе текст. */
function typeByHeader(header: string): string {
  const h = norm(header);
  if (!h) return 'text';
  const labels: [string, string][] = [
    ...LIST_AUX_TYPES.map((x): [string, string] => [x.key, x.label]),
    ...ATTR_TYPES.map((x): [string, string] => [x.key, x.label]),
    ...Object.entries(LEAK_FIELDS),
  ];
  return labels.find(([, label]) => norm(label) === h || norm(t(label)) === h)?.[0] ?? 'text';
}

const FLAG_WORDS = new Set(['да', 'нет', 'так', 'ні', 'yes', 'no', 'true', 'false']); // i18n-ignore — значения из файла

/** Тип новой колонки: по заголовку, иначе по содержимому — одни заливки или коды цвета, одни «да» / «нет». */
function guessType(c: FileColumn): string {
  const byHeader = typeByHeader(c.header);
  if (byHeader !== 'text') return byHeader;
  if (!c.filled) return c.fills.length ? 'color' : 'text';
  if (c.samples.every((v) => /^#[0-9a-f]{6}$/i.test(v))) return 'color';
  // samples — первые три разных значения: три и больше — уже не флаг.
  return c.samples.length <= 2 && c.samples.every((v) => FLAG_WORDS.has(norm(v))) ? 'flag' : 'text';
}

/**
 * Сопоставление по умолчанию: заголовок совпал с названием колонки списка — в неё (каждая колонка списка — один
 * раз); у списка без колонок остальные колонки файла становятся новыми, иначе не импортируются.
 */
export function defaultTargets(cols: FileColumn[], listColumns: ListColumn[]): ImportTarget[] {
  const taken = new Set<string>();
  return cols.map((c): ImportTarget => {
    const h = norm(c.header);
    const match = h ? listColumns.find((lc) => !taken.has(lc.id) && (norm(listColumnTitle(lc)) === h || norm(columnTitle(lc)) === h)) : undefined;
    if (match) {
      taken.add(match.id);
      return `col:${match.id}`;
    }
    if (listColumns.length) return 'skip';
    return c.filled || c.fills.length ? `new:${guessType(c)}` : 'skip';
  });
}

export interface ImportPlan {
  /** Новые колонки списка и колонки файла, из которых они получились. */
  created: { index: number; column: ListColumn }[];
  /** Строки списка: «id колонки → значение»; id строкам даёт сам импорт (их могут быть десятки тысяч). */
  rows: Record<string, string>[];
  /** Строк файла без значений в выбранных колонках — не импортируются. */
  empty: number;
  /** Ячеек, текст которых длиннее предела ячейки списка и будет обрезан. */
  cut: number;
  /** Значений, не подходящих колонке PIndex: не импортируются. */
  invalid: number;
  /** Ячеек с заливкой, которую можно перенести (withFills: false — тоже считаются, но не переносятся). */
  filled: number;
  /** Колонки списка, в которые назначено больше одной колонки файла. */
  clashes: string[];
}

/** Что получится из листа при таком сопоставлении. */
export function planImport(sheet: XlsxSheet, hasHeader: boolean, cols: FileColumn[], targets: ImportTarget[], listColumns: ListColumn[], withFills = true): ImportPlan {
  const created: ImportPlan['created'] = [];
  const used = new Map<string, number>();
  /** Колонка файла → колонка списка (существующая или новая). */
  const dest: (ListColumn | undefined)[] = cols.map((c, i) => {
    const target = targets[i] ?? 'skip';
    if (target.startsWith('col:')) {
      const column = listColumns.find((lc) => lc.id === target.slice(4));
      if (column) used.set(column.id, (used.get(column.id) ?? 0) + 1);
      return column;
    }
    if (!target.startsWith('new:')) return undefined;
    const type = target.slice(4);
    // Заголовок, равный подписи типа, названием не становится: колонка и так называется по типу.
    const title = typeByHeader(c.header) === type && type !== 'text' ? '' : c.header.slice(0, 64);
    const column: ListColumn = { id: newId(), title, type };
    created.push({ index: c.index, column });
    return column;
  });

  const rows: Record<string, string>[] = [];
  let empty = 0;
  let cut = 0;
  let invalid = 0;
  let filled = 0;
  for (let r = hasHeader ? 1 : 0; r < sheet.rows.length; r++) {
    const cells: Record<string, string> = {};
    const fills: Record<string, string> = {};
    dest.forEach((column, i) => {
      if (!column) return;
      const text = sheet.rows[r]![cols[i]!.index] ?? '';
      // Цветовая метка: код цвета текстом, иначе заливка ячейки.
      const v = parseListCell(column.type, text) || (column.type === 'color' ? sheet.fills.get(`${r}:${cols[i]!.index}`) ?? '' : '');
      if (v) cells[column.id] = v;
      if (listCellCut(column.type, text)) cut++;
      if (listCellInvalid(column.type, text)) invalid++;
      // Белая заливка — обычный фон листа, а не цвет.
      const fill = listFillable(column.type) ? sheet.fills.get(`${r}:${cols[i]!.index}`) : undefined;
      if (fill && fill !== '#ffffff') fills[listFillKey(column.id)] = fill;
    });
    if (Object.keys(cells).length) {
      filled += Object.keys(fills).length;
      rows.push(withFills ? { ...cells, ...fills } : cells);
    } else empty++;
  }
  return { created, rows, empty, cut, invalid, filled, clashes: [...used].filter(([, n]) => n > 1).map(([id]) => id) };
}
