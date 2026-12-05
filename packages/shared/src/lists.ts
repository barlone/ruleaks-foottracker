import { z } from 'zod';
import { ATTR_TYPES, attrTypeLabel } from './attrTypes.ts';
import { DossierVisibility, Id, Share, Tag } from './domain.ts';

// Списки («пакетные операции»): именованная таблица из одной или нескольких колонок. У колонки — тип: атрибут
// (те же ключи, что у атрибутов досье, — ATTR_TYPES) или вспомогательный: текст без типа, флаг, цветовая метка.
// Значение ячейки — всегда строка: у флага '1' / '', у цветовой метки '#rrggbb' / ''.

/** Вспомогательные типы колонок (не атрибуты). */
export const LIST_AUX_TYPES = [
  { key: 'text', label: 'Текст' },
  { key: 'flag', label: 'Флаг' },
  { key: 'color', label: 'Цветовая метка' },
] as const;

export type ListAuxType = (typeof LIST_AUX_TYPES)[number]['key'];

const AUX_LABELS: Readonly<Record<string, string>> = Object.fromEntries(LIST_AUX_TYPES.map((x) => [x.key, x.label]));
const COLUMN_TYPE_KEYS = new Set<string>([...ATTR_TYPES.map((x) => x.key), ...LIST_AUX_TYPES.map((x) => x.key)]);

export const isListAuxType = (type: string): type is ListAuxType => Object.hasOwn(AUX_LABELS, type);

/** Подпись типа колонки (русская; интерфейс переводит её там, где показывает). */
export const listColumnTypeLabel = (type: string): string => AUX_LABELS[type] ?? attrTypeLabel(type) ?? type;

export const LIST_MAX_COLUMNS = 50;
export const LIST_MAX_ROWS = 100_000;
export const LIST_MAX_CELL = 2000;

export const ListColumn = z.object({
  id: Id,
  /** Своё название колонки; пустое — показывается подпись типа. */
  title: z.string().trim().max(64),
  type: z.string().refine((v) => COLUMN_TYPE_KEYS.has(v), 'BAD_COLUMN_TYPE'),
});

export const ListRow = z.object({
  id: Id,
  /** id колонки → значение; пустые значения не хранятся. */
  cells: z.record(Id, z.string().max(LIST_MAX_CELL)),
});

/** Списки, как досье, публичными не бывают: в них те же персональные данные. */
export const DataList = z.object({
  id: Id,
  ownerId: Id,
  title: z.string().min(1).max(256),
  descriptionMd: z.string().max(100_000),
  tags: z.array(Tag).max(50),
  visibility: DossierVisibility,
  shares: z.array(Share),
  columns: z.array(ListColumn).max(LIST_MAX_COLUMNS),
  rows: z.array(ListRow).max(LIST_MAX_ROWS),
  version: z.number().int(),
  updatedAt: z.string(),
});

export const DataListSummary = DataList.pick({ id: true, ownerId: true, title: true, tags: true, visibility: true, updatedAt: true }).extend({
  /** Колонки списка — в миниатюре видно, из чего он состоит. */
  columns: z.array(ListColumn),
  rowCount: z.number().int(),
  role: z.enum(['owner', 'editor', 'viewer']),
});

export type ListColumn = z.infer<typeof ListColumn>;
export type ListRow = z.infer<typeof ListRow>;
export type DataList = z.infer<typeof DataList>;
export type DataListSummary = z.infer<typeof DataListSummary>;

/** Правка одной ячейки. */
export const ListCellEdit = z.object({ rowId: Id, columnId: Id, value: z.string().max(LIST_MAX_CELL) });
export type ListCellEdit = z.infer<typeof ListCellEdit>;

/** Название колонки, как его видит пользователь: своё или подпись типа. */
export const listColumnTitle = (c: Pick<ListColumn, 'title' | 'type'>): string => c.title || listColumnTypeLabel(c.type);

const COLOR_RE = /^#[0-9a-f]{6}$/i;

/** Значение ячейки в виде, в каком оно хранится: флаг — '1' / '', метка — цвет / '', остальное — текст без краёв. */
export function normalizeListCell(type: string, value: string): string {
  if (type === 'flag') return value === '1' ? '1' : '';
  if (type === 'color') return COLOR_RE.test(value) ? value.toLowerCase() : '';
  return value.replace(/\r\n?/g, '\n').trim().slice(0, LIST_MAX_CELL);
}

/** Слова, которые при вставке из буфера считаются поднятым флагом. */
const TRUE_WORDS = new Set(['1', 'true', 'да', 'так', 'yes', 'y', 'д', '+', 'x', 'х', '✓', '✔']); // i18n-ignore

/** Текст из буфера обмена или файла → значение ячейки колонки этого типа. */
export function parseListCell(type: string, text: string): string {
  if (type === 'flag') return TRUE_WORDS.has(text.trim().toLowerCase()) ? '1' : '';
  return normalizeListCell(type, text);
}

/** Строка после правки ячеек: пустые значения убираются, значения приводятся к типу колонки. */
export function applyListCells(row: ListRow, edits: readonly { columnId: string; value: string }[], columns: readonly ListColumn[]): ListRow {
  const cells = { ...row.cells };
  for (const e of edits) {
    const col = columns.find((c) => c.id === e.columnId);
    if (!col) continue;
    const v = normalizeListCell(col.type, e.value);
    if (v) cells[col.id] = v;
    else delete cells[col.id];
  }
  return { ...row, cells };
}

/** Флаг и цветовая метка хранят служебные значения ('1', '#rrggbb'), а не текст. */
const isMarkType = (type: string) => type === 'flag' || type === 'color';

/** Колонки, значения которых при такой смене структуры сбрасываются: тип сменился на флаг / метку или с них. */
export function retypedListColumns(before: readonly ListColumn[], after: readonly ListColumn[]): ListColumn[] {
  const was = new Map(before.map((c) => [c.id, c.type]));
  return after.filter((c) => was.has(c.id) && was.get(c.id) !== c.type && (isMarkType(c.type) || isMarkType(was.get(c.id)!)));
}

/**
 * Строки после смены структуры: значения удалённых колонок убираются, значения колонок, сменивших тип на флаг /
 * метку или с них, сбрасываются. Смена между текстом и типами атрибутов значения не трогает.
 */
export function rowsForColumns(rows: readonly ListRow[], before: readonly ListColumn[], after: readonly ListColumn[]): ListRow[] {
  const reset = new Set(retypedListColumns(before, after).map((c) => c.id));
  const kept = new Set(after.map((c) => c.id));
  if (!reset.size && before.every((c) => kept.has(c.id))) return [...rows];
  return rows.map((r) => ({ ...r, cells: Object.fromEntries(Object.entries(r.cells).filter(([id]) => kept.has(id) && !reset.has(id))) }));
}

/** Таблица из буфера обмена (Excel, Google Таблицы — TSV; одна колонка — строки): ячейки в кавычках могут быть многострочными. */
export function parseClipboardTable(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const s = text.replace(/\r\n?/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === '\t') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      out.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    out.push(row);
  }
  return out;
}
