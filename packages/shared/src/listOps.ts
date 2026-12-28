import { z } from 'zod';
import { Id } from './domain.ts';
import { attrValueKey } from './itemIdentity.ts';
import { listDate } from './listSearch.ts';
import { LIST_MAX_CELL, LIST_MAX_COLUMNS, LIST_PINDEX, LIST_TEXTLIST, listFillKey, listOpenColumns, textListItems, type ListCellEdit, type ListColumn, type ListRow } from './lists.ts';

// Операции над списком (вкладка «Операции»). Расчёт — чистая функция: браузер показывает по ней, что получится,
// сервер выполняет её же над строками из хранилища.

/** Что делать со значениями остальных колонок, когда строки с одним значением сливаются в одну. */
export const ListMergeAction = z.discriminatedUnion('do', [
  /** Первое непустое значение, в порядке строк. */
  z.object({ do: z.literal('first') }),
  /** Все разные значения в одной ячейке через разделитель (у текстового списка он всегда свой — «; »). */
  z.object({ do: z.literal('join'), sep: z.string().min(1).max(10) }),
]);
export type ListMergeAction = z.infer<typeof ListMergeAction>;

export const ListDedupe = z.object({
  /** Колонка, значения которой становятся уникальными. */
  columnId: Id,
  /** id остальных колонок → действие; колонка без действия — первое значение. */
  others: z.record(Id, ListMergeAction).refine((v) => Object.keys(v).length <= LIST_MAX_COLUMNS),
});
export type ListDedupe = z.infer<typeof ListDedupe>;

/** Колонки с датами: сравниваются как даты в любой записи. */
export const isListDateType = (type: string): boolean => type === 'bdays' || type === 'ddays' || type === 'regdates';

const isMark = (type: string) => type === 'flag' || type === 'color';

/** Колонки, по которым можно дедуплицировать: у флага и метки повторы — норма. */
export const listDedupeColumns = <C extends Pick<ListColumn, 'type'>>(columns: readonly C[]): C[] => columns.filter((c) => !isMark(c.type));

/** Можно ли соединять значения колонки: флаг, метка и PIndex — одно значение. */
export const listJoinable = (type: string): boolean => !isMark(type) && type !== LIST_PINDEX;

/** Значение в сравнимом виде: телефон, дата, документ в разной записи — одно значение, текст — без регистра и лишних пробелов. */
function cellKey(type: string, value: string): string {
  if (type === LIST_PINDEX) return value;
  if (type === LIST_TEXTLIST) return textListItems(value).map((v) => attrValueKey('text', v)).sort().join('\n');
  if (isListDateType(type)) return listDate(value) ?? attrValueKey('text', value);
  // Значение из одних знаков («—») в сравнимом виде пусто: сравнивается как текст.
  return attrValueKey(type, value) || value.trim();
}

/** Разные значения колонки по порядку строк; повтор в другой записи пропускается. */
function distinct(type: string, values: readonly string[]): string[] {
  const seen = new Set<string>();
  return values.filter((v) => {
    const key = cellKey(type === LIST_TEXTLIST ? 'text' : type, v);
    return !seen.has(key) && !!seen.add(key);
  });
}

export interface ListDedupeResult {
  /** Все строки после операции. */
  rows: ListRow[];
  /** Оставшиеся строки, у которых изменились ячейки. */
  changed: ListRow[];
  /** id удалённых строк. */
  removed: string[];
  /** Сколько значений повторялось. */
  groups: number;
  /** В скольких ячейках соединённые значения не поместились (LIST_MAX_CELL) — лишние отброшены. */
  cut: number;
}

/**
 * Дедупликация: из строк с одним значением колонки остаётся первая, на своём месте, остальные колонки сводятся по
 * op.others. Строки с пустым значением не трогаются: пустота — не повтор. В «неизменяемой» колонке остаётся значение
 * первой строки, даже пустое. Заливка ячейки — первая по порядку строк.
 */
export function dedupeListRows(rows: readonly ListRow[], columns: readonly ListColumn[], op: ListDedupe): ListDedupeResult {
  const res: ListDedupeResult = { rows: [...rows], changed: [], removed: [], groups: 0, cut: 0 };
  const main = columns.find((c) => c.id === op.columnId);
  if (!main || isMark(main.type)) return res;
  const groups = new Map<string, ListRow[]>();
  for (const row of rows) {
    const value = row.cells[main.id];
    if (!value) continue;
    const key = cellKey(main.type, value);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  const others = listOpenColumns(columns).filter((c) => c.id !== main.id);
  const merged = new Map<string, ListRow>();
  const removed = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    res.groups++;
    const [first, ...rest] = group as [ListRow, ...ListRow[]];
    for (const r of rest) removed.add(r.id);
    const cells = { ...first.cells };
    let changed = false;
    for (const c of others) {
      const values = group.map((r) => r.cells[c.id]).filter((v): v is string => !!v);
      if (!values.length) continue;
      const action = op.others[c.id];
      let next = values[0]!;
      if (action?.do === 'join' && listJoinable(c.type)) {
        const list = c.type === LIST_TEXTLIST;
        const [head, ...tail] = distinct(c.type, list ? values.flatMap(textListItems) : values);
        next = head ?? next;
        const sep = list ? '; ' : action.sep;
        let cut = false;
        for (const v of tail) {
          if (next.length + sep.length + v.length > LIST_MAX_CELL) cut = true;
          else next += sep + v;
        }
        if (cut) res.cut++;
      }
      if (next !== cells[c.id]) {
        cells[c.id] = next;
        changed = true;
      }
    }
    for (const c of columns) {
      const key = listFillKey(c.id);
      const fill = cells[key] ? undefined : group.find((r) => r.cells[key])?.cells[key];
      if (!fill) continue;
      cells[key] = fill;
      changed = true;
    }
    if (changed) merged.set(first.id, { ...first, cells });
  }
  if (!removed.size) return res;
  return {
    ...res,
    rows: rows.filter((r) => !removed.has(r.id)).map((r) => merged.get(r.id) ?? r),
    changed: [...merged.values()],
    removed: [...removed],
  };
}

// ---------- Сортировка ----------

export const ListSortKey = z.object({ columnId: Id, desc: z.boolean() });
export type ListSortKey = z.infer<typeof ListSortKey>;

/** Колонки сортировки по старшинству: следующая различает строки, равные по предыдущим. */
export const ListSort = z.object({
  keys: z.array(ListSortKey).min(1).max(LIST_MAX_COLUMNS).refine((keys) => new Set(keys.map((k) => k.columnId)).size === keys.length, 'DUPLICATE_COLUMN'),
});
export type ListSort = z.infer<typeof ListSort>;

/** Числа внутри текста сравниваются как числа («дом 2» перед «дом 10»), регистр не важен. */
const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

/**
 * Значения колонки в сортируемом виде; null — пусто. Дата — ГГГГММДД, непонятная дата — после всех дат; телефоны и
 * документы — без разделителей. Флаг пустым не бывает: снятый — тоже значение.
 */
function sortValue(type: string, value: string | undefined): string | null {
  if (type === 'flag') return value ? '1' : '0';
  if (!value) return null;
  // Со сдвигом в положительные: минус в тексте при сравнении теряется. Значение — не длиннее 9 цифр.
  if (type === LIST_PINDEX) return String(Number(value) + 1_000_000_000);
  if (isListDateType(type)) return listDate(value)?.split('.').reverse().join('') ?? `я${value}`; // i18n-ignore
  return type === LIST_TEXTLIST || type === 'text' || type === 'color' ? value : cellKey(type, value);
}

/**
 * id строк в новом порядке. Пустые значения — в конце при любом направлении, равные строки остаются в прежнем порядке.
 * Колонки, которых в списке нет, пропускаются.
 */
export function sortListRows(rows: readonly ListRow[], columns: readonly ListColumn[], op: ListSort): string[] {
  const ranks = op.keys.flatMap((k) => {
    const type = columns.find((c) => c.id === k.columnId)?.type;
    if (type === undefined) return [];
    // Место каждого значения среди разных: сравнение текста дорогое, а строк — до ста тысяч.
    const values = rows.map((r) => sortValue(type, r.cells[k.columnId]));
    const rank = new Map<string, number>();
    let n = 0;
    let prev: string | undefined;
    for (const v of [...new Set(values.filter((v) => v !== null))].sort(collator.compare)) {
      if (prev !== undefined && collator.compare(prev, v) !== 0) n++;
      rank.set(v, n);
      prev = v;
    }
    return [values.map((v) => (v === null ? Infinity : k.desc ? -rank.get(v)! : rank.get(v)!))];
  });
  return rows
    .map((_, i) => i)
    .sort((a, b) => {
      for (const r of ranks) if (r[a] !== r[b]) return r[a]! < r[b]! ? -1 : 1;
      return a - b;
    })
    .map((i) => rows[i]!.id);
}

// ---------- Заливка цветом по условию ----------

/** Особые условия заливки по типу колонки. Новое — запись здесь и его расчёт. */
export const LIST_FILL_SPECIAL: Readonly<Record<string, readonly { id: string; label: string }[]>> = {
  tgids: [{ id: 'funstat-comments', label: 'Большая разница количества комментариев с FunStat' }],
};

export const listFillSpecial = (type: string): readonly { id: string; label: string }[] => (Object.hasOwn(LIST_FILL_SPECIAL, type) ? LIST_FILL_SPECIAL[type]! : []);

/**
 * Заливка ячеек колонки у строк rows: color — '#rrggbb', '' — снять заливку. Правки — только там, где цвет меняется;
 * выполняются обычной правкой ячеек (lists.setCells), в «неизменяемой» колонке тоже: значения не трогаются.
 */
export function fillListEdits(rows: readonly ListRow[], columnId: string, color: string): ListCellEdit[] {
  const key = listFillKey(columnId);
  return rows.filter((r) => (r.cells[key] ?? '') !== color).map((r) => ({ rowId: r.id, columnId: key, value: color }));
}

/**
 * Большая ли разница между числом комментариев пользователя в нашей базе и в FunStat (в любую сторону). Порог растёт с
 * нашим числом: до 10 — больше 5, до 100 — больше 20, до 1000 — больше 50, выше — больше 100.
 */
export function funstatGapBig(ours: number, funstat: number): boolean {
  const limit = ours <= 10 ? 5 : ours <= 100 ? 20 : ours <= 1000 ? 50 : 100;
  return Math.abs(ours - funstat) > limit;
}

/** Запуск заливки по особому условию: его расчёт — длительное задание сервера. color: '' — снять заливку. */
export const ListFillRequest = z.object({
  listId: Id,
  columnId: Id,
  color: z.union([z.literal(''), z.string().regex(/^#[0-9a-f]{6}$/i)]),
  special: z.literal('funstat-comments'),
});
export type ListFillRequest = z.infer<typeof ListFillRequest>;

export interface ListFillJobView {
  id: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  listId: string;
  listTitle: string;
  color: string;
  /** Разных Telegram ID всего и проверено. */
  total: number;
  done: number;
  /** ID с большой разницей и ячеек, у которых изменился цвет. */
  matched: number;
  filled: number;
  /** ID, чьи данные FunStat не отдаёт (пользователь их закрыл): пропущены, заливка не менялась. */
  hidden: number;
  error: string | null;
}
