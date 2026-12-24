import {
  LEAK_FIELDS, LIST_CHECK_DEPTH, LIST_CHECK_WORDS_MAX, LIST_CHECK_WORD_MAX, LIST_PHONE_KINDS, LIST_ROW_FILTER_ALL, LIST_TEXTLIST, listCheckWords, listColumnTitle, listCopyFits, newId,
  type ListAmbiguity, type ListColumn, type ListPhoneKind, type ListRowCheck, type ListRowFilter, type ListRowJoin, type ListSearchRequest, type ListTargetMode,
} from '@ft/shared';
import { guessListField } from '../lists/lists.ts';

// «Поиск списком» (вкладка поиска по атрибутам): общее без разметки.

/** Настройки поиска списком: живут в странице поиска, чтобы переключение вкладок их не сбрасывало. */
export interface ListSetup {
  sourceId: string;
  targetId: string;
  /** Отмеченные варианты поиска (ListSearchVariant.id); null — изначальные (defaultOn). */
  variants: Set<string> | null;
  /** Правило единственного варианта (ListAmbiguity) — одно на все отмеченные поиски по ФИО; null — писать всё найденное. */
  nameRule: ListAmbiguity | null;
  /** Какие телефоны исходного списка искать — одно на все отмеченные поиски по телефону. */
  phoneKinds: readonly ListPhoneKind[];
  /** Строка, по которой ничего не нашлось или искать нечего, даёт строку результата из данных исходного списка. */
  keepUnfound: boolean;
  /** Какие строки исходного списка идут в поиск. */
  filter: ListRowFilter;
  /** Колонка-флаг исходного списка, которой отмечаются обработанные строки; null — не отмечать. */
  markColumnId: string | null;
  /** Что делать со строками непустого списка результатов; null — ещё не выбрано. */
  targetMode: ListTargetMode | null;
  /** Колонки списка результатов, в которые пишет поиск; null — все. */
  targetColumns: Set<string> | null;
  /** Колонка — текстовый список → поле ответа шлюза; нет записи — догадка по названию (guessListField). */
  mapping: Record<string, string>;
  /** Текстовые списки, отмеченные «Сворачивать адреса»; действует, пока колонка собирает адреса. */
  foldAddrs: readonly string[];
  /** Колонки, которые берутся из исходного списка как есть. */
  copies: ListCopyDraft[];
  /** Фильтр строк результата: дерево условий, которое строка должна пройти, чтобы попасть в список. */
  checks: ListCheckDraft[];
}

/** Перенос колонки в форме: со своим id (ключ строки), колонка может быть ещё не выбрана (''). */
export interface ListCopyDraft {
  id: string;
  from: string;
  to: string;
}

/**
 * Новая строка «взять из исходного списка»: колонка результата, которую иначе никто не заполнит, и одноимённая с ней
 * колонка исходного списка — если такая пара есть; иначе обе выбирает пользователь.
 */
export function newCopyDraft(source: readonly ListColumn[], unfilled: readonly ListColumn[]): ListCopyDraft {
  const name = (c: ListColumn) => listColumnTitle(c).trim().toLowerCase();
  for (const to of unfilled) {
    const from = source.find((c) => name(c) === name(to) && listCopyFits(c.type, to.type));
    if (from) return { id: newId(), from: from.id, to: to.id };
  }
  return { id: newId(), from: '', to: '' };
}

/**
 * Условие или группа фильтра в форме: как ListRowCheck, но со своим id (отметка чекбоксом, ключ строки), возраст
 * может быть ещё не введён (null), колонка — не выбрана (''), слова — строка «через запятую», как её набрали.
 */
export type ListCheckDraft =
  | { id: string; join: ListRowJoin; kind: 'age'; op: 'gt' | 'lt'; years: number | null }
  | { id: string; join: ListRowJoin; kind: 'column'; op: 'empty' | 'filled'; columnId: string }
  | { id: string; join: ListRowJoin; kind: 'words'; columnId: string; text: string }
  | { id: string; join: ListRowJoin; kind: 'group'; rules: ListCheckDraft[] };

/** Новое условие формы: «возраст больше 18», связка «И». */
export const newCheckDraft = (): ListCheckDraft => ({ id: newId(), join: 'and', kind: 'age', op: 'gt', years: 18 });

/** Слова условия «колонка содержит» из строки формы; null — слов нет, их слишком много или слово слишком длинное. */
export function checkWords(text: string): string[] | null {
  const words = listCheckWords(text);
  return words.length && words.length <= LIST_CHECK_WORDS_MAX && words.every((w) => w.length <= LIST_CHECK_WORD_MAX) ? words : null;
}

/** Условия формы → условия запроса; null — какое-то условие не заполнено. */
export function listChecks(drafts: readonly ListCheckDraft[]): ListRowCheck[] | null {
  const out: ListRowCheck[] = [];
  for (const c of drafts) {
    if (c.kind === 'age') {
      if (c.years === null) return null;
      out.push({ kind: 'age', join: c.join, op: c.op, years: c.years });
    } else if (c.kind === 'column') {
      if (!c.columnId) return null;
      out.push({ kind: 'column', join: c.join, op: c.op, columnId: c.columnId });
    } else if (c.kind === 'words') {
      const words = checkWords(c.text);
      if (!c.columnId || !words) return null;
      out.push({ kind: 'words', join: c.join, columnId: c.columnId, words });
    } else {
      const rules = listChecks(c.rules);
      if (!rules?.length) return null;
      out.push({ kind: 'group', join: c.join, rules });
    }
  }
  return out;
}

/** Условия запроса → условия формы (у каждого — новый id). */
const draftChecks = (checks: readonly ListRowCheck[]): ListCheckDraft[] =>
  checks.map((c): ListCheckDraft => {
    if (c.kind === 'group') return { id: newId(), join: c.join, kind: 'group', rules: draftChecks(c.rules) };
    if (c.kind === 'words') return { id: newId(), join: c.join, kind: 'words', columnId: c.columnId, text: c.words.join(', ') };
    return { ...c, id: newId() };
  });

/** Настройки формы из запроса на поиск — так загружаются сохранённые параметры. */
export const setupFromRequest = (r: ListSearchRequest): ListSetup => ({
  sourceId: r.sourceId,
  targetId: r.targetId,
  variants: new Set(r.variants),
  // В запросе правило записано у каждого варианта по ФИО; в форме оно общее.
  nameRule: Object.values(r.ambiguity)[0] ?? null,
  phoneKinds: r.phoneKinds,
  keepUnfound: r.keepUnfound,
  filter: r.filter,
  markColumnId: r.markColumnId,
  targetMode: r.targetMode,
  targetColumns: new Set(r.columns),
  mapping: r.mapping,
  foldAddrs: r.foldAddrs,
  copies: r.copies.map((c) => ({ ...c, id: newId() })),
  checks: draftChecks(r.checks),
});

// ---------- Правка дерева условий ----------

/** Все id дерева: условий и групп. */
export function checkIds(list: readonly ListCheckDraft[]): string[] {
  return list.flatMap((c) => (c.kind === 'group' ? [c.id, ...checkIds(c.rules)] : [c.id]));
}

/**
 * Заменить условие или группу с этим id: fn возвращает новое, несколько (группа → её условия) или ничего
 * (удаление). Группа, оставшаяся без условий, убирается.
 */
export function editCheck(list: readonly ListCheckDraft[], id: string, fn: (c: ListCheckDraft) => ListCheckDraft | ListCheckDraft[] | null): ListCheckDraft[] {
  const out: ListCheckDraft[] = [];
  for (const c of list) {
    if (c.id === id) {
      const next = fn(c);
      if (next) out.push(...(Array.isArray(next) ? next : [next]));
    } else if (c.kind === 'group') {
      const rules = editCheck(c.rules, id, fn);
      if (rules.length) out.push({ ...c, rules });
    } else out.push(c);
  }
  return out;
}

/** Сколько уровней групп в списке: 0 — одни условия. */
const groupLevels = (list: readonly ListCheckDraft[]): number =>
  list.reduce((max, c) => (c.kind === 'group' ? Math.max(max, 1 + groupLevels(c.rules)) : max), 0);

/**
 * Собрать отмеченные условия в группу: она встаёт на место первого из них и берёт его связку. Группируются только
 * соседи по уровню (все отмеченные — в одном списке), не меньше двух и не весь уровень внутри группы (это была бы
 * группа в группе без толку); глубже LIST_CHECK_DEPTH группы не вкладываются. null — так сгруппировать нельзя.
 */
export function groupChecks(list: readonly ListCheckDraft[], ids: ReadonlySet<string>, level = 0): ListCheckDraft[] | null {
  const picked = list.filter((c) => ids.has(c.id));
  if (picked.length) {
    if (picked.length !== ids.size || picked.length < 2) return null;
    if (level > 0 && picked.length === list.length) return null;
    if (level + 1 + groupLevels(picked) > LIST_CHECK_DEPTH) return null;
    const first = picked[0]!;
    const group: ListCheckDraft = { id: newId(), join: first.join, kind: 'group', rules: picked };
    return list.flatMap((c) => (c === first ? [group] : ids.has(c.id) ? [] : [c]));
  }
  for (const [i, c] of list.entries()) {
    if (c.kind !== 'group') continue;
    const rules = groupChecks(c.rules, ids, level + 1);
    if (rules) return list.map((x, j) => (j === i ? { ...c, rules } : x));
  }
  return null;
}

/** Разгруппировать: условия группы встают на её место, первое берёт её связку. */
export const ungroupCheck = (list: readonly ListCheckDraft[], id: string): ListCheckDraft[] =>
  editCheck(list, id, (c) => (c.kind === 'group' ? c.rules.map((r, i) => (i ? r : { ...r, join: c.join })) : c));

/** Дописать условие в конец группы. */
export const addToGroup = (list: readonly ListCheckDraft[], id: string, rule: ListCheckDraft): ListCheckDraft[] =>
  editCheck(list, id, (c) => (c.kind === 'group' ? { ...c, rules: [...c.rules, rule] } : c));

/** Другой список результатов — другие колонки: условия по колонкам остаются на месте, но колонку надо выбрать заново. */
export const resetCheckColumns = (list: readonly ListCheckDraft[]): ListCheckDraft[] =>
  list.map((c) => (c.kind === 'group' ? { ...c, rules: resetCheckColumns(c.rules) } : c.kind === 'age' ? c : { ...c, columnId: '' }));

export const EMPTY_LIST_SETUP: ListSetup = {
  sourceId: '', targetId: '', variants: null, nameRule: null, phoneKinds: LIST_PHONE_KINDS, keepUnfound: false, filter: LIST_ROW_FILTER_ALL, markColumnId: null, targetMode: null, targetColumns: null, mapping: {}, foldAddrs: [], copies: [], checks: [],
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
