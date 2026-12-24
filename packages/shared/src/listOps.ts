import { z } from 'zod';
import { Id } from './domain.ts';
import { attrValueKey } from './itemIdentity.ts';
import { listDate } from './listSearch.ts';
import { LIST_MAX_CELL, LIST_MAX_COLUMNS, LIST_TEXTLIST, textListItems, type ListColumn, type ListRow } from './lists.ts';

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

const isMark = (type: string) => type === 'flag' || type === 'color';

/** Колонки, по которым можно дедуплицировать: у флага и метки повторы — норма. */
export const listDedupeColumns = <C extends Pick<ListColumn, 'type'>>(columns: readonly C[]): C[] => columns.filter((c) => !isMark(c.type));

/** Можно ли соединять значения колонки: флаг и метка — одно значение. */
export const listJoinable = (type: string): boolean => !isMark(type);

/** Значение в сравнимом виде: телефон, дата, документ в разной записи — одно значение, текст — без регистра и лишних пробелов. */
function cellKey(type: string, value: string): string {
  if (type === LIST_TEXTLIST) return textListItems(value).map((v) => attrValueKey('text', v)).sort().join('\n');
  if (type === 'bdays' || type === 'ddays' || type === 'regdates') return listDate(value) ?? attrValueKey('text', value);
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
 * op.others. Строки с пустым значением не трогаются: пустота — не повтор.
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

  const others = columns.filter((c) => c.id !== main.id);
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
