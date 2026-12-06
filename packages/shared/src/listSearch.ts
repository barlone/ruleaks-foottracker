import { z } from 'zod';
import { Id } from './domain.ts';
import { attrValueKey } from './itemIdentity.ts';
import {
  LIST_MAX_CELL, LIST_TEXTLIST, joinTextList, listConditionColumns, listRowAdmitted, listSearchVariants, textListItemText,
  type ListColumn, type ListRow, type ListRowFilter, type ListSearchVariant,
} from './lists.ts';
import { LEAK_FIELDS, parseNameQuery, type LeakCard, type LeakField, type LeakTuple, type SearchKindId } from './search.ts';

// «Поиск списком» (вкладка поиска по атрибутам): для каждой строки исходного списка делаются поиски по выбранным
// вариантам, записи всех утечек сводятся в строки списка результатов. Здесь — общее для сервера и страницы:
// запрос на запуск, соответствие колонок списка результатов полям ответа шлюза, запросы по строке и сама свёртка.

/** Что делать с уже имеющимися строками непустого списка результатов: очистить или дописать в конец. */
export const ListTargetMode = z.enum(['clear', 'append']);
export type ListTargetMode = z.infer<typeof ListTargetMode>;

/**
 * Условие фильтра строк результата — строка дописывается в список результатов, только если выполнены все:
 * возраст (по колонке даты рождения) больше / меньше years полных лет; колонка пуста / заполнена.
 */
export const ListRowCheck = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('age'), op: z.enum(['gt', 'lt']), years: z.number().int().min(0).max(150) }),
  z.object({ kind: z.literal('column'), op: z.enum(['empty', 'filled']), columnId: Id }),
]);
export type ListRowCheck = z.infer<typeof ListRowCheck>;

/** Запуск «Поиска списком» (listSearch.start). */
export const ListSearchRequest = z.object({
  sourceId: Id,
  targetId: Id,
  /** Отмеченные варианты поиска — ListSearchVariant.id. */
  variants: z.array(z.string().max(120)).min(1).max(100),
  /** Отбор строк исходного списка (ListRowFilter). */
  filter: z.object({
    start: z.number().int().min(1).nullable(),
    count: z.number().int().min(1).nullable(),
    cond: z.object({ columnId: Id, value: z.string().max(16) }).nullable(),
  }),
  /** Обязателен, когда список результатов не пуст. */
  targetMode: ListTargetMode.nullable(),
  /** Колонки списка результатов, в которые писать найденное. */
  columns: z.array(Id).min(1).max(50),
  /** Колонка — текстовый список → поле ответа шлюза, значения которого она собирает. */
  mapping: z.record(Id, z.string().max(32)),
  /** Фильтр строк результата: в список попадают только строки, прошедшие все условия. */
  checks: z.array(ListRowCheck).max(20).default([]),
});
export type ListSearchRequest = z.infer<typeof ListSearchRequest>;

/** Ход и итог задания «Поиск списком» — что видит страница. */
export interface ListSearchJobView {
  id: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  sourceId: string;
  sourceTitle: string;
  targetId: string;
  targetTitle: string;
  /** Строк исходного списка, по которым идёт поиск (пропущенные отбором не входят), и сколько из них обработано. */
  total: number;
  done: number;
  /** Номер последней обработанной строки в исходном списке (с 1) — с какой продолжать после остановки. */
  lastRow: number | null;
  /** По скольким строкам что-то нашлось и сколько строк записано в список результатов. */
  found: number;
  written: number;
  /** Строк, пропущенных отбором: не прошли условие допуска или нет значения для отмеченных вариантов поиска. */
  skipped: number;
  /** Строк результата, отсеянных фильтром (в список не записаны). */
  rejected: number;
  /** Поисков, на которые шлюз ответил ошибкой. */
  errors: number;
  /** Почему задание остановилось (failed) — по-русски, как отвечает сервер. */
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

// ---------- Колонки списка результатов ----------

/** Куда писать найденное: колонка списка результатов, поле ответа шлюза; multi — текстовый список (значения копятся). */
export interface ListResultColumn {
  id: string;
  field: LeakField;
  multi: boolean;
}

const isLeakField = (f: string | undefined): f is LeakField => !!f && Object.hasOwn(LEAK_FIELDS, f);

/**
 * Поле ответа шлюза, которым заполняется колонка: у колонки-атрибута — одноимённое (если оно у шлюза есть), у
 * текстового списка — назначенное пользователем. null — поиск такую колонку не заполняет (флаг, метка, текст,
 * атрибут без поля у шлюза, текстовый список без назначения).
 */
export function listResultField(column: Pick<ListColumn, 'id' | 'type'>, mapping: Readonly<Record<string, string>>): LeakField | null {
  const field = column.type === LIST_TEXTLIST ? mapping[column.id] : column.type;
  return isLeakField(field) ? field : null;
}

/** Отмеченные колонки списка результатов, которые поиск может заполнить. */
export function listResultColumns(
  columns: readonly Pick<ListColumn, 'id' | 'type'>[], chosen: ReadonlySet<string>, mapping: Readonly<Record<string, string>>,
): ListResultColumn[] {
  const out: ListResultColumn[] = [];
  for (const c of columns) {
    if (!chosen.has(c.id)) continue;
    const field = listResultField(c, mapping);
    if (field) out.push({ id: c.id, field, multi: c.type === LIST_TEXTLIST });
  }
  return out;
}

// ---------- Запросы по строке исходного списка ----------

/** Дата из ячейки («01.02.1990», «1.2.1990», «1990-02-01») → ДД.ММ.ГГГГ; не дата — null. */
export function listDate(cell: string): string | null {
  const v = cell.trim();
  const ru = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(v);
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(v);
  const [d, m, y] = ru ? [ru[1]!, ru[2]!, ru[3]!] : iso ? [iso[3]!, iso[2]!, iso[1]!] : ['', '', ''];
  if (!y || Number(d) < 1 || Number(d) > 31 || Number(m) < 1 || Number(m) > 12) return null;
  return `${d.padStart(2, '0')}.${m.padStart(2, '0')}.${y}`;
}

export interface ListRowQuery {
  variant: string;
  kind: SearchKindId;
  value: string;
}

/**
 * Поиски по одной строке исходного списка — по каждому отмеченному варианту, у которого в строке есть значение.
 * ФИО с датой рождения: «ФИО ДД.ММ.ГГГГ»; если даты в строке нет, такой вариант ищет по одному ФИО. По одной
 * колонке ФИО поиск без даты идёт один раз и только когда по ней нет поиска с датой: тот же ФИО без даты нашёл бы
 * те же записи и ещё чужие. ФИО, которое шлюз не примет (правила parseNameQuery), пропускается.
 */
export function listRowQueries(row: ListRow, variants: readonly ListSearchVariant[]): ListRowQuery[] {
  const out: ListRowQuery[] = [];
  /** Колонки ФИО, по которым есть поиск с датой. */
  const dated = new Set<string>();
  /** Колонка ФИО → вариант, от имени которого пойдёт поиск без даты (первый из подходящих). */
  const plain = new Map<string, ListSearchVariant>();
  for (const v of variants) {
    const column = v.columns[0]!;
    const value = (row.cells[column] ?? '').trim();
    if (!value) continue;
    if (v.kind !== 'name') {
      out.push({ variant: v.id, kind: v.kind, value });
      continue;
    }
    const date = v.withBday ? listDate(row.cells[v.columns[1]!] ?? '') : null;
    if (!date) {
      if (!plain.has(column)) plain.set(column, v);
    } else if (!parseNameQuery(`${value} ${date}`).problem) {
      dated.add(column);
      out.push({ variant: v.id, kind: v.kind, value: `${value} ${date}` });
    }
  }
  for (const [column, v] of plain) {
    const value = (row.cells[column] ?? '').trim();
    if (dated.has(column) || parseNameQuery(value).problem) continue;
    out.push({ variant: v.id, kind: v.kind, value });
  }
  return out;
}

/** Строка исходного списка, отобранная в поиск: её номер в списке (с 1) и поиски по ней. */
export interface PlannedListRow {
  pos: number;
  queries: ListRowQuery[];
}

/**
 * Строки исходного списка, по которым пойдёт поиск (rows — в порядке списка): со строки filter.start, проходящие
 * условие допуска и имеющие хотя бы один поиск (значение для отмеченного варианта, пригодное для шлюза).
 * В filter.count входят только такие строки — «искать 20 строк» значит двадцать поисков по строкам, а не двадцать
 * первых строк, среди которых искать может быть не по чему. skipped — сколько строк пропущено по дороге.
 */
export function planListRows(
  rows: readonly ListRow[], filter: ListRowFilter, variants: readonly ListSearchVariant[],
): { rows: PlannedListRow[]; skipped: number } {
  const out: PlannedListRow[] = [];
  let skipped = 0;
  for (let i = Math.max(0, (filter.start ?? 1) - 1); i < rows.length; i++) {
    if (filter.count !== null && out.length >= filter.count) break;
    const queries = listRowAdmitted(rows[i]!, filter.cond) ? listRowQueries(rows[i]!, variants) : [];
    if (queries.length) out.push({ pos: i + 1, queries });
    else skipped++;
  }
  return { rows: out, skipped };
}

/** Отмеченные варианты поиска исходного списка (неизвестные id отбрасываются). */
export function chosenListVariants(columns: readonly Pick<ListColumn, 'id' | 'type'>[], ids: readonly string[]): ListSearchVariant[] {
  const want = new Set(ids);
  return listSearchVariants(columns).filter((v) => want.has(v.id));
}

/** Колонка условия допуска строки существует и годится (флаг или цветовая метка). */
export const listConditionValid = (columns: readonly Pick<ListColumn, 'id' | 'type'>[], columnId: string): boolean =>
  listConditionColumns(columns).some((c) => c.id === columnId);

// ---------- Фильтр строк результата ----------

/** Колонка списка результатов с датой рождения — по ней считается возраст; null — такой колонки нет. */
export const listAgeColumn = (cols: readonly ListResultColumn[]): ListResultColumn | null => cols.find((c) => c.field === 'bdays') ?? null;

/** Полных лет на момент now по дате из ячейки (у текстового списка — по первой дате); не дата — null. */
export function listAge(cell: string | undefined, now: Date): number | null {
  const date = listDate((cell ?? '').split(';')[0]!);
  if (!date) return null;
  const [d, m, y] = date.split('.').map(Number) as [number, number, number];
  const before = now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d);
  const age = now.getFullYear() - y - (before ? 1 : 0);
  return age >= 0 ? age : null;
}

/**
 * Почему условия фильтра нельзя применить к этим колонкам: 'age' — нет колонки даты рождения, 'column' — условие
 * ссылается на колонку, которую поиск не заполняет (она пуста у всех строк). null — всё применимо.
 */
export function listChecksProblem(checks: readonly ListRowCheck[], cols: readonly ListResultColumn[]): 'age' | 'column' | null {
  if (checks.some((c) => c.kind === 'age') && !listAgeColumn(cols)) return 'age';
  if (checks.some((c) => c.kind === 'column' && !cols.some((x) => x.id === c.columnId))) return 'column';
  return null;
}

/**
 * Проходит ли строка результата (ячейки по id колонки) все условия фильтра. Возраст — строго больше / меньше;
 * строка без даты рождения условие по возрасту не проходит: проверить его не по чему.
 */
export function listRowPasses(cells: Readonly<Record<string, string>>, checks: readonly ListRowCheck[], cols: readonly ListResultColumn[], now: Date): boolean {
  if (!checks.length) return true;
  const ageColumn = listAgeColumn(cols);
  const age = ageColumn ? listAge(cells[ageColumn.id], now) : null;
  return checks.every((c) => {
    if (c.kind === 'column') return (c.op === 'filled') === !!cells[c.columnId];
    return age !== null && (c.op === 'gt' ? age > c.years : age < c.years);
  });
}

// ---------- Свёртка записей утечек в строки списка результатов ----------
// Записи (кортежи) всех утечек, найденные по одной строке исходного списка, сводятся в строки списка результатов.
// От записи берутся только значения полей, у которых есть колонка. Две записи не противоречат друг другу, если ни
// в одной колонке-атрибуте (одно значение на строку) у них нет разных значений; в текстовых списках значения
// просто копятся и противоречием не бывают. Непротиворечивые записи сливаются в одну строку.
//
// «Не противоречит» — не транзитивно: запись без идентификаторов подходит сразу к двум строкам с разными ИНН.
// Чтобы итог не зависел от порядка ответа шлюза, правила такие:
//   1. записи обрабатываются от самых «определённых» (больше заполненных колонок-атрибутов) к остальным;
//   2. запись идёт в ту строку, с которой у неё больше всего совпавших колонок-атрибутов, при равенстве — где больше
//      общих значений в текстовых списках (тот же адрес, телефон), затем в более раннюю; не подошла ни к одной —
//      начинает новую строку;
//   3. строки, ставшие совместимыми после слияний, объединяются.
// Сравниваются значения, а не строки (attrValueKey): паспорт и ИНН — без разделителей, телефон — 7XXXXXXXXXX,
// текст — без регистра; ФИО совпадают и тогда, когда одно — начало другого («Иванов Иван» и «Иванов Иван Иванович»),
// даты — в любом из написаний. В колонку-атрибут пишется самое частое значение (у ФИО — самое полное).

interface Variant {
  key: string;
  text: string;
  count: number;
}

interface Group {
  /** Колонка-атрибут → варианты значения (все — «одно и то же» по правилам сравнения). */
  scalar: Map<string, Variant[]>;
  /** Текстовый список → значения по порядку появления. */
  multi: Map<string, Variant[]>;
}

const valueKey = (field: LeakField, value: string): string => (field === 'bdays' || field === 'ddays' ? listDate(value) ?? attrValueKey(field, value) : attrValueKey(field, value));

const nameTokens = (key: string) => key.split(/[\s.,]+/).filter(Boolean);

/** Одно ли это значение: ключи равны; ФИО — ещё и когда одно — начало другого по словам. */
function sameValue(field: LeakField, a: string, b: string): boolean {
  if (a === b) return true;
  if (field !== 'names') return false;
  const [x, y] = [nameTokens(a), nameTokens(b)];
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length > 0 && short.every((t, i) => t === long[i]);
}

function variantsOf(field: LeakField, values: readonly string[] | undefined): Variant[] {
  const out: Variant[] = [];
  for (const raw of values ?? []) {
    const text = raw.trim();
    const key = text ? valueKey(field, text) : '';
    if (!key) continue;
    const had = out.find((v) => v.key === key);
    if (had) had.count++;
    else out.push({ key, text, count: 1 });
  }
  return out;
}

function addVariants(into: Variant[], from: readonly Variant[]): void {
  for (const v of from) {
    const had = into.find((x) => x.key === v.key);
    if (had) had.count += v.count;
    else into.push({ ...v });
  }
}

/** Сколько колонок-атрибутов совпало; -1 — есть колонка, где значения у обоих есть и они разные. */
function shared(a: Group, b: Group, cols: readonly ListResultColumn[]): number {
  let n = 0;
  for (const c of cols) {
    if (c.multi) continue;
    const [x, y] = [a.scalar.get(c.id), b.scalar.get(c.id)];
    if (!x?.length || !y?.length) continue;
    if (!x.some((p) => y.some((q) => sameValue(c.field, p.key, q.key)))) return -1;
    n++;
  }
  return n;
}

/** Сколько значений текстовых списков у двух строк общие — довод при равенстве по колонкам-атрибутам. */
function sharedMulti(a: Group, b: Group): number {
  let n = 0;
  for (const [id, x] of a.multi) {
    const y = b.multi.get(id);
    if (y) for (const p of x) if (y.some((q) => q.key === p.key)) n++;
  }
  return n;
}

function merge(into: Group, from: Group): void {
  for (const [id, list] of from.scalar) {
    const had = into.scalar.get(id);
    if (had) addVariants(had, list);
    else into.scalar.set(id, list.map((v) => ({ ...v })));
  }
  for (const [id, list] of from.multi) {
    const had = into.multi.get(id);
    if (had) addVariants(had, list);
    else into.multi.set(id, list.map((v) => ({ ...v })));
  }
}

function groupOf(t: LeakTuple, cols: readonly ListResultColumn[]): Group | null {
  const g: Group = { scalar: new Map(), multi: new Map() };
  for (const c of cols) {
    // В текстовом списке «;» — разделитель: внутри значения он заменяется сразу, чтобы одинаковые значения совпали.
    const list = variantsOf(c.field, c.multi ? t[c.field]?.map(textListItemText) : t[c.field]);
    if (list.length) (c.multi ? g.multi : g.scalar).set(c.id, list);
  }
  return g.scalar.size || g.multi.size ? g : null;
}

/** Значение колонки-атрибута: у ФИО — самое полное (больше слов), затем самое частое, затем первое. */
function pick(field: LeakField, list: readonly Variant[]): string {
  let best = list[0]!;
  const words = (v: Variant) => (field === 'names' ? nameTokens(v.key).length : 0);
  for (const v of list) if (words(v) > words(best) || (words(v) === words(best) && v.count > best.count)) best = v;
  return best.text.slice(0, LIST_MAX_CELL);
}

/**
 * Записи утечек → строки списка результатов (ячейки по id колонки). leaks — всё найденное по одной строке
 * исходного списка; одна и та же запись (утечка + номер), пришедшая из двух поисков, учитывается один раз.
 */
export function aggregateLeakTuples(leaks: readonly LeakCard[], cols: readonly ListResultColumn[]): Record<string, string>[] {
  const seen = new Set<string>();
  const tuples: Group[] = [];
  for (const card of leaks) for (const t of card.tuples ?? []) {
    const id = `${card.leak}\n${t.tuple}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const g = groupOf(t, cols);
    if (g) tuples.push(g);
  }
  // Сначала самые определённые записи: к ним потом присоединяются остальные. Сортировка устойчивая.
  tuples.sort((a, b) => b.scalar.size - a.scalar.size);

  const groups: Group[] = [];
  for (const t of tuples) {
    let best: Group | null = null;
    let bestScore = -1;
    for (const g of groups) {
      const n = shared(g, t, cols);
      if (n < 0) continue;
      const score = n * 1000 + Math.min(999, sharedMulti(g, t));
      if (score > bestScore) {
        best = g;
        bestScore = score;
      }
    }
    if (best) merge(best, t);
    else groups.push(t);
  }
  // Строки, ставшие совместимыми после слияний (например, запись с двумя написаниями ФИО связала две строки).
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < groups.length && !changed; i++) for (let j = i + 1; j < groups.length; j++) {
      if (shared(groups[i]!, groups[j]!, cols) < 0) continue;
      merge(groups[i]!, groups[j]!);
      groups.splice(j, 1);
      changed = true;
      break;
    }
  }

  return groups.map((g) => {
    const cells: Record<string, string> = {};
    for (const c of cols) {
      if (c.multi) {
        const list = g.multi.get(c.id);
        // Элемент длиннее ячейки в список не попал бы — обрезается.
        if (list?.length) cells[c.id] = joinTextList(list.map((v) => v.text.slice(0, LIST_MAX_CELL)));
      } else {
        const list = g.scalar.get(c.id);
        if (list?.length) cells[c.id] = pick(c.field, list);
      }
    }
    return cells;
  }).filter((cells) => Object.keys(cells).length > 0);
}
