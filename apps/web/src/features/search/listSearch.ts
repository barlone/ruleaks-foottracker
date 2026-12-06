import { LEAK_FIELDS, LIST_ROW_FILTER_ALL, LIST_TEXTLIST, type LeakField, type ListColumn, type ListRowCheck, type ListRowFilter, type ListTargetMode } from '@ft/shared';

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

/** Название колонки → поле шлюза: «Телефоны» → phones, «Email-ы» → emails. Порядок важен: «Email-адреса» — почта. */
const GUESSES: [RegExp, LeakField][] = [
  [/mail|почт|мейл/i, 'emails'], // i18n-ignore
  [/телефон|phone|моб/i, 'phones'], // i18n-ignore
  [/адрес|address/i, 'addrs'], // i18n-ignore
  [/загран/i, 'forpasps'], // i18n-ignore
  [/паспорт/i, 'pasps'], // i18n-ignore
  [/снилс/i, 'snilss'], // i18n-ignore
  [/инн/i, 'inns'], // i18n-ignore
  [/telegram|телеграм/i, 'tgids'], // i18n-ignore
  [/ссылк|соцсет|link|url/i, 'weblinks'], // i18n-ignore
  [/госномер|номер.*авто|plate/i, 'plates'], // i18n-ignore
  [/авто|транспорт|машин/i, 'vehicles'], // i18n-ignore
  [/карт/i, 'bankcards'], // i18n-ignore
  [/организац/i, 'orgs'], // i18n-ignore
  [/работ/i, 'works'], // i18n-ignore
  [/уч[её]б|образован/i, 'educs'], // i18n-ignore
  [/фио|им[яе]н|name/i, 'names'], // i18n-ignore
  [/ник/i, 'niks'], // i18n-ignore
  [/проч|инфо|примеч/i, 'infos'], // i18n-ignore
];

/** Поле шлюза для колонки — текстового списка по её названию; '' — не угадалось, выберет пользователь. */
export function guessListField(title: string): LeakField | '' {
  return GUESSES.find(([re]) => re.test(title))?.[1] ?? '';
}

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
