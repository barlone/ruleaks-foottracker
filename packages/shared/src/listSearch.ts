import { z } from 'zod';
import { Id, type ListSearchPreset } from './domain.ts';
import { attrValueKey } from './itemIdentity.ts';
import {
  LIST_MAX_CELL, LIST_TEXTLIST, joinTextList, listConditionColumns, listRowAdmitted, listSearchVariants, normalizeListCell, textListItemText,
  type ListColumn, type ListRow, type ListRowFilter, type ListSearchVariant,
} from './lists.ts';
import { LEAK_FIELDS, parseNameQuery, tgIdOf, type LeakCard, type LeakField, type LeakTuple, type SearchKindId } from './search.ts';

// «Поиск списком» (вкладка поиска по атрибутам): для каждой строки исходного списка делаются поиски по выбранным
// вариантам, записи всех утечек сводятся в строки списка результатов. Здесь — общее для сервера и страницы:
// запрос на запуск, соответствие колонок списка результатов полям ответа шлюза, запросы по строке и сама свёртка.

/** Что делать с уже имеющимися строками непустого списка результатов: очистить или дописать в конец. */
export const ListTargetMode = z.enum(['clear', 'append']);
export type ListTargetMode = z.infer<typeof ListTargetMode>;

/** Связка условия фильтра с предыдущим условием того же уровня; у первого в списке не действует. */
export const ListRowJoin = z.enum(['and', 'or']);
export type ListRowJoin = z.infer<typeof ListRowJoin>;

/**
 * Фильтр строк результата — дерево условий: строка дописывается в список результатов, только если оно выполнено.
 * Условие: возраст (по колонке даты рождения) больше / меньше years полных лет; колонка пуста / заполнена;
 * колонка содержит хотя бы одно из слов words — целым словом, без учёта регистра (listCellHasWord).
 * Группа — условия в скобках. У каждого условия и группы — связка с предыдущим («И» / «ИЛИ»); «И» связывает
 * сильнее «ИЛИ» (как в логике и в SQL), иной порядок задаётся группой.
 */
export type ListRowCheck =
  | { kind: 'age'; join: ListRowJoin; op: 'gt' | 'lt'; years: number }
  | { kind: 'column'; join: ListRowJoin; op: 'empty' | 'filled'; columnId: string }
  | { kind: 'words'; join: ListRowJoin; columnId: string; words: string[] }
  | { kind: 'group'; join: ListRowJoin; rules: ListRowCheck[] };

/** Сколько групп может быть вложено одна в другую и сколько условий и групп всего в фильтре. */
export const LIST_CHECK_DEPTH = 3;
export const LIST_CHECK_MAX = 60;

/** Сколько слов в условии «колонка содержит» и предельная длина слова. */
export const LIST_CHECK_WORDS_MAX = 50;
export const LIST_CHECK_WORD_MAX = 64;

const rowCheckLeaves = [
  z.object({ kind: z.literal('age'), join: ListRowJoin, op: z.enum(['gt', 'lt']), years: z.number().int().min(0).max(150) }),
  z.object({ kind: z.literal('column'), join: ListRowJoin, op: z.enum(['empty', 'filled']), columnId: Id }),
  z.object({ kind: z.literal('words'), join: ListRowJoin, columnId: Id, words: z.array(z.string().trim().min(1).max(LIST_CHECK_WORD_MAX)).min(1).max(LIST_CHECK_WORDS_MAX) }),
] as const;

// Схема разворачивается на LIST_CHECK_DEPTH уровней, а не описывается рекурсивно: глубина вложенности ограничена
// самой схемой, и запрос с тысячей вложенных групп отвергается разбором, а не переполняет стек.
export const ListRowCheck: z.ZodType<ListRowCheck> = (() => {
  let node: z.ZodType<ListRowCheck> = z.discriminatedUnion('kind', [...rowCheckLeaves]);
  for (let level = 0; level < LIST_CHECK_DEPTH; level++) {
    const group = z.object({ kind: z.literal('group'), join: ListRowJoin, rules: z.array(node).min(1).max(20) });
    node = z.discriminatedUnion('kind', [...rowCheckLeaves, group]);
  }
  return node;
})();

/** Все условия дерева (без групп) — для проверок применимости. */
export function listCheckLeaves(checks: readonly ListRowCheck[]): Exclude<ListRowCheck, { kind: 'group' }>[] {
  return checks.flatMap((c) => (c.kind === 'group' ? listCheckLeaves(c.rules) : [c]));
}

/** Сколько в дереве условий и групп. */
export const listChecksCount = (checks: readonly ListRowCheck[]): number =>
  checks.reduce((n, c) => n + 1 + (c.kind === 'group' ? listChecksCount(c.rules) : 0), 0);

/**
 * Колонка списка результатов, которую заполняет не поиск, а исходный список: у каждой строки результата в ней значение
 * колонки from той строки, по которой она найдена. Сейчас — один к одному; преобразование значения со временем
 * добавится сюда необязательным полем, а выполняться будет в copyListCells — единственном месте переноса.
 */
export const ListColumnCopy = z.object({
  /** Колонка исходного списка. */
  from: Id,
  /** Колонка списка результатов. */
  to: Id,
});
export type ListColumnCopy = z.infer<typeof ListColumnCopy>;

/**
 * Правило для варианта «ФИО без даты рождения»: найденное по ФИО пишется, только если в ответе один вариант
 * «ФИО + дата рождения» (singlePerson). При неоднозначности: skip — не писать ничего, source — одну строку из данных
 * исходного списка (ФИО и колонки copies). Нет правила — пишется всё найденное.
 */
export const ListAmbiguity = z.enum(['skip', 'source']);
export type ListAmbiguity = z.infer<typeof ListAmbiguity>;

/** Запуск «Поиска списком» (listSearch.start). */
export const ListSearchRequest = z.object({
  sourceId: Id,
  targetId: Id,
  /** Отмеченные варианты поиска — ListSearchVariant.id. */
  variants: z.array(z.string().max(120)).min(1).max(100),
  /** Отмеченный вариант «ФИО без даты» → что делать, если людей с таким ФИО несколько; нет записи — писать всех. */
  ambiguity: z.record(z.string().max(120), ListAmbiguity).default({}),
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
  /** Колонки, которые берутся из исходного списка; поиск в них не пишет, даже если они есть в columns. */
  copies: z.array(ListColumnCopy).max(50).default([]),
  /**
   * Колонка-флаг исходного списка: флаг поднимается у строки, по которой поиск прошёл без потерь (listMarkColumns).
   * null — строки исходного списка не отмечаются.
   */
  markColumnId: Id.nullable().default(null),
  /** Фильтр строк результата: в список попадают только строки, для которых выполнено дерево условий. */
  checks: z.array(ListRowCheck).max(20).refine((x) => listChecksCount(x) <= LIST_CHECK_MAX).default([]),
});
export type ListSearchRequest = z.infer<typeof ListSearchRequest>;

/** Параметры сохранённого набора; null — набор устарел: под нынешнюю схему запроса он уже не подходит. */
export function listPresetParams(preset: Pick<ListSearchPreset, 'params'>): ListSearchRequest | null {
  const parsed = ListSearchRequest.safeParse(preset.params);
  return parsed.success ? parsed.data : null;
}

/** Ход и итог задания «Поиск списком» — что видит страница. */
export interface ListSearchJobView {
  id: string;
  /** queued — ждёт свободного исполнителя (или продолжения после перезапуска сервера). */
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  sourceId: string;
  sourceTitle: string;
  targetId: string;
  targetTitle: string;
  /** Имя внешнего воркера, который исполняет задание; null — его исполняет сервер сайта. */
  worker: string | null;
  /** Сколько строк исходного списка отмечено флагом «обработано» (markColumnId). */
  marked: number;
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
  /** Строк, по которым ФИО без даты рождения оказалось неоднозначным (ListAmbiguity): найденное по нему не записано. */
  ambiguous: number;
  /** Поисков, на которые шлюз ответил ошибкой. */
  errors: number;
  /** Поисков, на которые шлюз отдал не все записи (слишком много или не хватило времени). */
  truncated: number;
  /** Почему задание остановилось (failed) — по-русски, как отвечает сервер. */
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/** Задание не закончено: идёт или ждёт в очереди. */
export const listSearchActive = (job: Pick<ListSearchJobView, 'state'> | null | undefined): boolean =>
  job?.state === 'running' || job?.state === 'queued';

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

/** Отмеченные колонки списка результатов, которые поиск может заполнить; copies — эти заполняет исходный список. */
export function listResultColumns(
  columns: readonly Pick<ListColumn, 'id' | 'type'>[], chosen: ReadonlySet<string>, mapping: Readonly<Record<string, string>>,
  copies: readonly ListColumnCopy[] = [],
): ListResultColumn[] {
  const out: ListResultColumn[] = [];
  for (const c of columns) {
    if (!chosen.has(c.id) || copies.some((x) => x.to === c.id)) continue;
    const field = listResultField(c, mapping);
    if (field) out.push({ id: c.id, field, multi: c.type === LIST_TEXTLIST });
  }
  return out;
}

// ---------- Колонки из исходного списка ----------

const isMark = (type: string) => type === 'flag' || type === 'color';

/**
 * Можно ли перенести значение колонки одного типа в колонку другого как есть: флаг и цветовая метка хранят служебные
 * значения и переносятся только в такую же колонку, остальное — текст.
 */
export const listCopyFits = (from: string, to: string): boolean => (isMark(from) || isMark(to) ? from === to : true);

/**
 * Почему перенос колонок невозможен: 'column' — одной из колонок нет, 'type' — типы несовместимы, 'twice' — в одну
 * колонку переносятся две. null — всё в порядке.
 */
export function listCopiesProblem(
  copies: readonly ListColumnCopy[], source: readonly Pick<ListColumn, 'id' | 'type'>[], target: readonly Pick<ListColumn, 'id' | 'type'>[],
): 'column' | 'type' | 'twice' | null {
  const seen = new Set<string>();
  for (const x of copies) {
    const from = source.find((c) => c.id === x.from);
    const to = target.find((c) => c.id === x.to);
    if (!from || !to) return 'column';
    if (!listCopyFits(from.type, to.type)) return 'type';
    if (seen.has(to.id)) return 'twice';
    seen.add(to.id);
  }
  return null;
}

/** Ячейки результата, взятые из строки исходного списка: id колонки списка результатов → значение (пустых нет). */
export function copyListCells(row: ListRow, copies: readonly ListColumnCopy[], target: readonly Pick<ListColumn, 'id' | 'type'>[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const x of copies) {
    const type = target.find((c) => c.id === x.to)?.type;
    const value = type ? normalizeListCell(type, row.cells[x.from] ?? '') : '';
    if (value) out[x.to] = value;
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
 * ФИО с датой рождения: «ФИО ДД.ММ.ГГГГ»; если даты в строке нет, такой вариант ничего не ищет. По одному ФИО ищет
 * только вариант «ФИО без даты»; отмечены оба — он работает лишь по строкам, где нет поиска с датой: тот же ФИО без
 * даты нашёл бы те же записи и ещё чужие. Невозможная дата (31.02) — всё равно что никакой. ФИО, которое шлюз не
 * примет (правила parseNameQuery), пропускается.
 */
export function listRowQueries(row: ListRow, variants: readonly ListSearchVariant[]): ListRowQuery[] {
  const out: ListRowQuery[] = [];
  /** Колонки ФИО, по которым есть поиск с датой. */
  const dated = new Set<string>();
  /** Колонка ФИО → отмеченный вариант «ФИО без даты». */
  const plain = new Map<string, ListSearchVariant>();
  for (const v of variants) {
    const column = v.columns[0]!;
    const value = (row.cells[column] ?? '').trim();
    if (!value) continue;
    if (v.kind === 'tgid') {
      // Ник вместо ID искать нечем: шлюз ищет только по числу, а цифры из ника — чужой ID.
      const id = tgIdOf(value);
      if (id) out.push({ variant: v.id, kind: v.kind, value: id });
      continue;
    }
    if (v.kind !== 'name') {
      out.push({ variant: v.id, kind: v.kind, value });
      continue;
    }
    if (!v.withBday) {
      plain.set(column, v);
      continue;
    }
    const date = listDate(row.cells[v.columns[1]!] ?? '');
    if (date && !parseNameQuery(`${value} ${date}`).problem) {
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

/** Строка исходного списка, отобранная в поиск: её id, номер в списке (с 1) и поиски по ней. */
export interface PlannedListRow {
  id: string;
  pos: number;
  queries: ListRowQuery[];
  /** Ячейки, которые получит каждая найденная по ней строка (copyListCells); нет — переносить нечего. */
  copied?: Record<string, string>;
}

/**
 * Строки исходного списка, по которым пойдёт поиск (rows — в порядке списка): со строки filter.start, проходящие
 * условие допуска и имеющие хотя бы один поиск (значение для отмеченного варианта, пригодное для шлюза).
 * В filter.count входят только такие строки — «искать 20 строк» значит двадцать поисков по строкам, а не двадцать
 * первых строк, среди которых искать может быть не по чему. skipped — сколько строк пропущено по дороге.
 */
export function planListRows(
  rows: readonly ListRow[], filter: ListRowFilter, variants: readonly ListSearchVariant[],
  copies: readonly ListColumnCopy[] = [], target: readonly Pick<ListColumn, 'id' | 'type'>[] = [],
): { rows: PlannedListRow[]; skipped: number } {
  const out: PlannedListRow[] = [];
  let skipped = 0;
  for (let i = Math.max(0, (filter.start ?? 1) - 1); i < rows.length; i++) {
    if (filter.count !== null && out.length >= filter.count) break;
    const queries = listRowAdmitted(rows[i]!, filter.cond) ? listRowQueries(rows[i]!, variants) : [];
    if (!queries.length) {
      skipped++;
      continue;
    }
    const planned: PlannedListRow = { id: rows[i]!.id, pos: i + 1, queries };
    const copied = copyListCells(rows[i]!, copies, target);
    if (Object.keys(copied).length) planned.copied = copied;
    out.push(planned);
  }
  return { rows: out, skipped };
}

/** Отмеченные варианты поиска исходного списка (неизвестные id отбрасываются). */
export function chosenListVariants(columns: readonly Pick<ListColumn, 'id' | 'type'>[], ids: readonly string[]): ListSearchVariant[] {
  const want = new Set(ids);
  return listSearchVariants(columns).filter((v) => want.has(v.id));
}

/** Вариант «ФИО без даты рождения» — только к нему применимо правило неоднозначности (ListAmbiguity). */
export const isPlainName = (v: Pick<ListSearchVariant, 'kind' | 'withBday'>): boolean => v.kind === 'name' && !v.withBday;

/** Колонки исходного списка, которыми можно отмечать обработанные строки, — флаги. */
export const listMarkColumns = <T extends Pick<ListColumn, 'type'>>(columns: readonly T[]): T[] => columns.filter((c) => c.type === 'flag');

/** Колонка условия допуска строки существует и годится (флаг или цветовая метка). */
export const listConditionValid = (columns: readonly Pick<ListColumn, 'id' | 'type'>[], columnId: string): boolean =>
  listConditionColumns(columns).some((c) => c.id === columnId);

// ---------- Фильтр строк результата ----------

/** Колонка, к которой применимы условия фильтра; field — поле ответа шлюза или тип колонки. */
export interface ListCheckColumn {
  id: string;
  field: string;
}

/** Колонки, к которым применим фильтр: заполняемые поиском и взятые из исходного списка (id и тип колонки результата). */
export const listCheckColumns = (cols: readonly ListResultColumn[], copied: readonly Pick<ListColumn, 'id' | 'type'>[]): ListCheckColumn[] =>
  [...cols, ...copied.map((c) => ({ id: c.id, field: c.type }))];

/** Колонка списка результатов с датой рождения — по ней считается возраст; null — такой колонки нет. */
export const listAgeColumn = (cols: readonly ListCheckColumn[]): ListCheckColumn | null => cols.find((c) => c.field === 'bdays') ?? null;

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
 * ссылается на колонку, которая останется незаполненной (она пуста у всех строк). null — всё применимо.
 */
export function listChecksProblem(checks: readonly ListRowCheck[], cols: readonly ListCheckColumn[]): 'age' | 'column' | null {
  const leaves = listCheckLeaves(checks);
  if (leaves.some((c) => c.kind === 'age') && !listAgeColumn(cols)) return 'age';
  if (leaves.some((c) => c.kind !== 'age' && !cols.some((x) => x.id === c.columnId))) return 'column';
  return null;
}

/** Текст → слова через пробел, с пробелами по краям: строчные, «ё» = «е», всё, что не буква и не цифра, — граница слова. */
// NFC: «й» из двух знаков (буква + надстрочный) иначе распалась бы на границе слова.
const wordLine = (s: string): string => ` ${s.normalize('NFC').toLowerCase().replaceAll('ё', 'е').split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ')} `; // i18n-ignore

/** Список слов из строки «через запятую»: без пустых и повторов (сравнение — как при поиске слова). */
export function listCheckWords(text: string): string[] {
  const seen = new Set<string>();
  return text.split(/[,;\n]/).map((w) => w.trim()).filter((w) => {
    const key = wordLine(w);
    if (key === '  ' || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Есть ли в ячейке хотя бы одно из слов — именно словом, а не частью слова («Казань» не находится в «Казанькова»),
 * без учёта регистра. Слово из нескольких частей («mail.ru», «Набережные Челны») ищется как эти слова подряд.
 */
export function listCellHasWord(cell: string | undefined, words: readonly string[]): boolean {
  if (!cell) return false;
  const line = wordLine(cell);
  return words.some((w) => {
    const key = wordLine(w);
    return key !== '  ' && line.includes(key);
  });
}

/**
 * Список условий одного уровня делится связками «ИЛИ» на цепочки «И»: он выполнен, если выполнена хотя бы одна
 * цепочка целиком («И» связывает сильнее «ИЛИ»). Связка первого условия не действует; пустой список выполнен.
 */
export function listRulesHold<T extends { join: ListRowJoin }>(rules: readonly T[], holds: (rule: T) => boolean): boolean {
  let chain = true;
  for (const [i, rule] of rules.entries()) {
    if (i > 0 && rule.join === 'or') {
      if (chain) return true;
      chain = true;
    }
    if (chain) chain = holds(rule);
  }
  return chain;
}

/**
 * Проходит ли строка результата (ячейки по id колонки) фильтр. Возраст — строго больше / меньше; строка без даты
 * рождения условие по возрасту не проходит: проверить его не по чему.
 */
export function listRowPasses(cells: Readonly<Record<string, string>>, checks: readonly ListRowCheck[], cols: readonly ListCheckColumn[], now: Date): boolean {
  if (!checks.length) return true;
  const ageColumn = listAgeColumn(cols);
  const age = ageColumn ? listAge(cells[ageColumn.id], now) : null;
  const holds = (c: ListRowCheck): boolean => {
    if (c.kind === 'group') return listRulesHold(c.rules, holds);
    if (c.kind === 'column') return (c.op === 'filled') === !!cells[c.columnId];
    if (c.kind === 'words') return listCellHasWord(cells[c.columnId], c.words);
    return age !== null && (c.op === 'gt' ? age > c.years : age < c.years);
  };
  return listRulesHold(checks, holds);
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
// но строка сравнивается по самым полным своим написаниям: «Иванов», уже вошедший в строку «Иванов Иван», не делает
// её совместимой со строкой «Иванов Пётр»; даты — в любом из написаний. В колонку-атрибут пишется самое частое значение (у ФИО — самое полное).

interface Variant {
  key: string;
  text: string;
  count: number;
  /** Слова ФИО — разобраны один раз; у прочих полей пусто. */
  tokens: readonly string[];
}

/** Варианты значения одной колонки: ключ сравнения → вариант, по порядку появления. */
type Variants = Map<string, Variant>;

interface Group {
  /** Колонка-атрибут → варианты значения (все — «одно и то же» по правилам сравнения). */
  scalar: Map<string, Variants>;
  /** Текстовый список → значения по порядку появления. */
  multi: Map<string, Variants>;
  /** Колонка ФИО → посчитанное decisive(); слияние его сбрасывает. */
  names: Map<string, readonly Variant[]>;
}

const valueKey = (field: LeakField, value: string): string => (field === 'bdays' || field === 'ddays' ? listDate(value) ?? attrValueKey(field, value) : attrValueKey(field, value));

const nameTokens = (key: string) => key.split(/[\s.,]+/).filter(Boolean);

/** Одно начинается с другого по словам (или совпадает с ним). */
function samePrefix(x: readonly string[], y: readonly string[]): boolean {
  const n = Math.min(x.length, y.length);
  if (!n) return false;
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return false;
  return true;
}

function variantsOf(field: LeakField, values: readonly string[] | undefined): Variants {
  const out: Variants = new Map();
  for (const raw of values ?? []) {
    const text = raw.trim();
    const key = text ? valueKey(field, text) : '';
    if (!key) continue;
    const had = out.get(key);
    if (had) had.count++;
    else out.set(key, { key, text, count: 1, tokens: field === 'names' ? nameTokens(key) : [] });
  }
  return out;
}

/**
 * Варианты ФИО, по которым строка сравнивается с другими: неполное написание («Иванов»), когда в строке есть более
 * полное с тем же началом («Иванов Иван»), не в счёт: оно — начало любого «Иванов …» и связало бы строку с чужой
 * («Иванов Пётр»). Сравнение идёт по самым полным написаниям.
 */
function decisive(g: Group, columnId: string, list: Variants): readonly Variant[] {
  const known = g.names.get(columnId);
  if (known) return known;
  const all = [...list.values()];
  const out = all.filter((v) => !all.some((x) => x.tokens.length > v.tokens.length && v.tokens.every((w, k) => w === x.tokens[k])));
  g.names.set(columnId, out);
  return out;
}

/** Есть ли у двух наборов общий ключ. */
function intersects(x: Variants, y: Variants): boolean {
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  for (const key of small.keys()) if (big.has(key)) return true;
  return false;
}

/** Сколько слов в самом полном ФИО записи: записи с полным ФИО разбираются раньше записей с одной фамилией. */
function nameWords(g: Group, cols: readonly ListResultColumn[]): number {
  let n = 0;
  for (const c of cols) if (!c.multi && c.field === 'names') for (const v of g.scalar.get(c.id)?.values() ?? []) n = Math.max(n, v.tokens.length);
  return n;
}

/** Сколько колонок-атрибутов (scalars) совпало; -1 — есть колонка, где значения у обоих есть и они разные. */
function shared(a: Group, b: Group, scalars: readonly ListResultColumn[]): number {
  let n = 0;
  for (const c of scalars) {
    const x = a.scalar.get(c.id);
    const y = x && b.scalar.get(c.id);
    if (!x || !y) continue;
    if (c.field === 'names') {
      const dy = decisive(b, c.id, y);
      if (!decisive(a, c.id, x).some((p) => dy.some((q) => p.key === q.key || samePrefix(p.tokens, q.tokens)))) return -1;
    } else if (!intersects(x, y)) return -1;
    n++;
  }
  return n;
}

/** Сколько значений текстовых списков у двух строк общие — довод при равенстве по колонкам-атрибутам. */
function sharedMulti(a: Group, b: Group): number {
  let n = 0;
  for (const [id, x] of b.multi) {
    const y = a.multi.get(id);
    if (!y) continue;
    const [small, big] = x.size <= y.size ? [x, y] : [y, x];
    for (const key of small.keys()) if (big.has(key)) n++;
  }
  return n;
}

function merge(into: Group, from: Group): void {
  for (const part of ['scalar', 'multi'] as const) {
    for (const [id, list] of from[part]) {
      const had = into[part].get(id);
      if (!had) {
        into[part].set(id, list);
        continue;
      }
      for (const v of list.values()) {
        const same = had.get(v.key);
        if (same) same.count += v.count;
        else had.set(v.key, v);
      }
    }
  }
  into.names.clear();
}

function groupOf(t: LeakTuple, cols: readonly ListResultColumn[]): Group | null {
  const g: Group = { scalar: new Map(), multi: new Map(), names: new Map() };
  for (const c of cols) {
    // В текстовом списке «;» — разделитель: внутри значения он заменяется сразу, чтобы одинаковые значения совпали.
    const list = variantsOf(c.field, c.multi ? t[c.field]?.map(textListItemText) : t[c.field]);
    if (list.size) (c.multi ? g.multi : g.scalar).set(c.id, list);
  }
  return g.scalar.size || g.multi.size ? g : null;
}

/** Значение колонки-атрибута: у ФИО — самое полное (больше слов), затем самое частое, затем первое. */
function pick(list: Variants): string {
  let best: Variant | null = null;
  for (const v of list.values()) {
    if (!best || v.tokens.length > best.tokens.length || (v.tokens.length === best.tokens.length && v.count > best.count)) best = v;
  }
  return best!.text.slice(0, LIST_MAX_CELL);
}

/**
 * Указатель строк по значениям колонок-атрибутов: с какими строками запись вообще может совпасть. Без него каждая
 * запись сравнивалась бы с каждой строкой, и тысячи записей занимали бы сервер на секунды. Строка годится записи,
 * если в каждой колонке у неё либо нет значения, либо есть общее; для отбора берётся колонка, по которой таких строк
 * меньше всего, остальные проверяет shared(). ФИО — по первому слову: у совпавших ФИО оно одно.
 */
class GroupIndex {
  private byKey = new Map<string, Map<string, Set<Group>>>();
  private empty = new Map<string, Set<Group>>();

  constructor(private scalars: readonly ListResultColumn[]) {
    for (const c of scalars) {
      this.byKey.set(c.id, new Map());
      this.empty.set(c.id, new Set());
    }
  }

  private keys(c: ListResultColumn, list: Variants): Iterable<string> {
    return c.field === 'names' ? new Set([...list.values()].map((v) => v.tokens[0] ?? '')) : list.keys();
  }

  /** Новая строка или строка, в которую влилась другая: значения у строки только прибавляются. */
  add(g: Group): void {
    for (const c of this.scalars) {
      const list = g.scalar.get(c.id);
      if (!list) {
        this.empty.get(c.id)!.add(g);
        continue;
      }
      this.empty.get(c.id)!.delete(g);
      const map = this.byKey.get(c.id)!;
      for (const key of this.keys(c, list)) {
        const set = map.get(key);
        if (set) set.add(g);
        else map.set(key, new Set([g]));
      }
    }
  }

  remove(g: Group): void {
    for (const c of this.scalars) {
      this.empty.get(c.id)!.delete(g);
      const list = g.scalar.get(c.id);
      if (list) for (const key of this.keys(c, list)) this.byKey.get(c.id)!.get(key)?.delete(g);
    }
  }

  /** Строки, среди которых все совместимые с g; null — отобрать нечем (у g нет колонок-атрибутов). Могут повторяться. */
  candidates(g: Group): Set<Group>[] | null {
    let best: Set<Group>[] | null = null;
    let size = Infinity;
    for (const c of this.scalars) {
      const list = g.scalar.get(c.id);
      if (!list) continue;
      const sets = [this.empty.get(c.id)!];
      for (const key of this.keys(c, list)) {
        const set = this.byKey.get(c.id)!.get(key);
        if (set) sets.push(set);
      }
      const n = sets.reduce((sum, s) => sum + s.size, 0);
      if (n < size) [best, size] = [sets, n];
    }
    return best;
  }
}

/** Могут ли два написания ФИО быть одним человеком: слова совпадают по порядку, инициал подходит к слову на ту же букву. */
function sameNameWords(x: readonly string[], y: readonly string[]): boolean {
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const [a, b] = [x[i]!, y[i]!];
    if (a !== b && !((a.length === 1 || b.length === 1) && a[0] === b[0])) return false;
  }
  return n > 0;
}

/**
 * Один ли человек в ответе на поиск по ФИО без даты рождения. Считаются варианты «ФИО + дата рождения»:
 *   none   — ничего не найдено;
 *   single — вариант один: дата рождения во всех записях одна, а ФИО записей с датой не противоречат друг другу
 *            (неполное ФИО и инициалы подходят к полному);
 *   many   — вариантов несколько;
 *   undated — записи есть, но ни в одной нет ФИО вместе с датой: сказать, сколько это людей, нельзя.
 * При single leaks — записи этого человека: с его ФИО или без ФИО; запись без даты с чужим ФИО (поиск по инициалам)
 * отброшена, а ФИО с инициалами заменено полным, иначе свёртка сочла бы его другим и дала вторую строку.
 */
export function singlePerson(leaks: readonly LeakCard[]): { state: 'none' | 'many' | 'undated' } | { state: 'single'; leaks: LeakCard[] } {
  const filled = (values: readonly string[] | undefined) => (values ?? []).map((v) => v.trim()).filter(Boolean);
  const words = (name: string) => nameTokens(attrValueKey('names', name));
  let found = false;
  let date: string | null = null;
  /** Разные ФИО записей с датой: ключ → слова и написание. */
  const names = new Map<string, { words: string[]; text: string }>();
  for (const card of leaks) for (const t of card.tuples ?? []) {
    found = true;
    const dates = filled(t.bdays);
    for (const d of dates) {
      const key = valueKey('bdays', d);
      if (date !== null && date !== key) return { state: 'many' };
      date = key;
    }
    if (!dates.length) continue;
    for (const text of filled(t.names)) {
      const w = words(text);
      const key = w.join(' ');
      if (!w.length || names.has(key)) continue;
      for (const x of names.values()) if (!sameNameWords(x.words, w)) return { state: 'many' };
      names.set(key, { words: w, text });
    }
  }
  if (!found) return { state: 'none' };
  if (!names.size) return { state: 'undated' };
  const size = (w: readonly string[]) => w.length * 1000 + w.join('').length;
  const full = [...names.values()].reduce((a, b) => (size(b.words) > size(a.words) ? b : a));
  const own = (t: LeakTuple): LeakTuple[] => {
    const list = filled(t.names);
    if (!list.length) return [t];
    if (!list.some((n) => sameNameWords(words(n), full.words))) return [];
    return [{ ...t, names: list.map((n) => (sameNameWords(words(n), full.words) && !samePrefix(words(n), full.words) ? full.text : n)) }];
  };
  return { state: 'single', leaks: leaks.map((card) => ({ ...card, tuples: (card.tuples ?? []).flatMap(own) })) };
}

/** Ячейки ФИО строки результата, составленной из исходного списка, — по тем же правилам, что и найденное поиском. */
export const listNameCells = (name: string, cols: readonly ListResultColumn[]): Record<string, string> =>
  aggregateLeakTuples([{ leak: '', tuples: [{ tuple: 0, names: [name] }] }], cols)[0] ?? {};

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
  // Сначала самые определённые записи: к ним потом присоединяются остальные; при равенстве — с более полным ФИО
  // (запись с одной фамилией выбирает строку, когда все полные имена уже разобраны). Сортировка устойчивая.
  const words = new Map(tuples.map((g) => [g, nameWords(g, cols)]));
  tuples.sort((a, b) => b.scalar.size - a.scalar.size || words.get(b)! - words.get(a)!);

  const scalars = cols.filter((c) => !c.multi);
  const index = new GroupIndex(scalars);
  /** Строка → её номер по порядку появления; после слияния двух строк остаётся меньший. */
  const order = new Map<Group, number>();
  for (const t of tuples) {
    let best: Group | null = null;
    let bestScore = -1;
    for (const set of index.candidates(t) ?? [order.keys()]) for (const g of set) {
      const n = shared(g, t, scalars);
      if (n < 0) continue;
      const score = n * 1000 + Math.min(999, sharedMulti(g, t));
      if (score > bestScore || (score === bestScore && order.get(g)! < order.get(best!)!)) {
        best = g;
        bestScore = score;
      }
    }
    if (best) merge(best, t);
    else {
      best = t;
      order.set(t, order.size);
    }
    index.add(best);
  }
  // Строки, ставшие совместимыми после слияний (например, запись с двумя написаниями ФИО связала две строки).
  // Порядок — как при переборе пар с начала после каждого слияния: несовместимые пары, которых слияние не коснулось,
  // остаются несовместимыми, поэтому перепроверяется только изменившаяся строка.
  /** Самая ранняя строка, совместимая с g, с номером меньше (before) или больше его собственного. */
  const match = (g: Group, before: boolean): Group | null => {
    const own = order.get(g)!;
    let found: Group | null = null;
    let at = Infinity;
    for (const set of index.candidates(g) ?? [order.keys()]) for (const x of set) {
      const n = order.get(x)!;
      if (x === g || n >= at || n < own !== before || shared(g, x, scalars) < 0) continue;
      found = x;
      at = n;
    }
    return found;
  };
  for (const start of [...order.keys()]) {
    if (!order.has(start)) continue;
    let g = start;
    for (let other = match(g, false); other; other = match(g, true) ?? match(g, false)) {
      const [into, from] = order.get(g)! < order.get(other)! ? [g, other] : [other, g];
      index.remove(from);
      order.delete(from);
      merge(into, from);
      index.add(into);
      g = into;
    }
  }
  const groups = [...order.keys()];

  return groups.map((g) => {
    const cells: Record<string, string> = {};
    for (const c of cols) {
      if (c.multi) {
        const list = g.multi.get(c.id);
        // Элемент длиннее ячейки в список не попал бы — обрезается.
        if (list) cells[c.id] = joinTextList([...list.values()].map((v) => v.text.slice(0, LIST_MAX_CELL)));
      } else {
        const list = g.scalar.get(c.id);
        if (list) cells[c.id] = pick(list);
      }
    }
    return cells;
  }).filter((cells) => Object.keys(cells).length > 0);
}
