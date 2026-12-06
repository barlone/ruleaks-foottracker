import { LEAK_FIELDS, LIST_ROW_FILTER_ALL, LIST_TEXTLIST, type ListColumn, type ListRowCheck, type ListRowFilter, type ListTargetMode } from '@ft/shared';
import { guessListField } from '../lists/lists.ts';

// «Поиск списком» (вкладка поиска по атрибутам): общее без разметки.

/** Настройки поиска списком: живут в странице поиска, чтобы переключение вкладок их не сбрасывало. */
export interface ListSetup {
  sourceId: string;
  targetId: string;
  /** Отмеченные варианты поиска (ListSearchVariant.id); null — изначальные (defaultOn). */
  variants: Set<string> | null;
  /** Какие строки исходного списка идут в поиск. */
  filter: ListRowFilter;
  /** Что делать со строками непустого списка результатов; null — ещё не выбрано. */
  targetMode: ListTargetMode | null;
  /** Колонки списка результатов, в которые пишет поиск; null — все. */
  targetColumns: Set<string> | null;
  /** Колонка — текстовый список → поле ответа шлюза; нет записи — догадка по названию (guessListField). */
  mapping: Record<string, string>;
  /** Фильтр строк результата: условия, которые строка должна пройти, чтобы попасть в список. */
  checks: ListCheckDraft[];
}

/** Условие фильтра в форме: как ListRowCheck, но возраст может быть ещё не введён (null), колонка — не выбрана (''). */
export type ListCheckDraft =
  | { kind: 'age'; op: 'gt' | 'lt'; years: number | null }
  | { kind: 'column'; op: 'empty' | 'filled'; columnId: string };

/** Условия формы → условия запроса; null — какое-то условие не заполнено. */
export function listChecks(drafts: readonly ListCheckDraft[]): ListRowCheck[] | null {
  const out: ListRowCheck[] = [];
  for (const c of drafts) {
    if (c.kind === 'age') {
      if (c.years === null) return null;
      out.push({ kind: 'age', op: c.op, years: c.years });
    } else {
      if (!c.columnId) return null;
      out.push(c);
    }
  }
  return out;
}

export const EMPTY_LIST_SETUP: ListSetup = {
  sourceId: '', targetId: '', variants: null, filter: LIST_ROW_FILTER_ALL, targetMode: null, targetColumns: null, mapping: {}, checks: [],
};

/** Соответствие «текстовый список → поле шлюза» для всех таких колонок: выбор пользователя или догадка. */
export function effectiveMapping(columns: readonly ListColumn[], mapping: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of columns) {
    if (c.type !== LIST_TEXTLIST) continue;
    const field = mapping[c.id] ?? guessListField(c.title);
    if (field && Object.hasOwn(LEAK_FIELDS, field)) out[c.id] = field;
  }
  return out;
}
