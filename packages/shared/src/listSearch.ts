import { z } from 'zod';
import { Id, type ListSearchPreset } from './domain.ts';
import { uniqueAddresses } from './address.ts';
import { attrValueKey } from './itemIdentity.ts';
import {
  LIST_MAX_CELL, LIST_PHONE_KINDS, LIST_SEARCH_KINDS, LIST_TEXTLIST, joinTextList, listOpenColumns, textListItems, listConditionColumns, listPhoneKind, listRowAdmitted, listSearchVariants, normalizeListCell, textListItemText,
  type ListColumn, type ListPhoneKind, type ListRow, type ListRowFilter, type ListSearchVariant,
} from './lists.ts';
import { LEAK_FIELDS, parseNameQuery, parseTgUser, tgIdOf, type LeakCard, type LeakField, type LeakTuple, type SearchKindId } from './search.ts';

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
 * Правило для вариантов поиска по ФИО (с датой рождения и без): найденное пишется, только если в ответе один вариант
 * «ФИО + дата рождения» (singlePerson). При неоднозначности: skip — не писать ничего, source — одну строку из данных
 * исходного списка (ФИО, дата рождения, если поиск шёл с ней, и колонки copies). Нет правила — пишется всё найденное.
 */
export const ListAmbiguity = z.enum(['skip', 'source']);
export type ListAmbiguity = z.infer<typeof ListAmbiguity>;

/**
 * Запуск «Поиска списком» (listSearch.start). targetId = sourceId — найденное дописывается в сами строки исходного
 * списка (fillListCells): новых строк нет, поэтому targetMode, keepUnfound, copies и правило 'source' не действуют, а
 * поиски по ФИО всегда идут с правилом единственного варианта.
 */
export const ListSearchRequest = z.object({
  sourceId: Id,
  targetId: Id,
  /** Отмеченные варианты поиска — ListSearchVariant.id. */
  variants: z.array(z.string().max(120)).min(1).max(100),
  /** Отмеченный вариант поиска по ФИО → что делать, если людей в ответе несколько; нет записи — писать всех. */
  ambiguity: z.record(z.string().max(120), ListAmbiguity).default({}),
  /** Какие номера исходного списка искать, если отмечен поиск по телефону (listPhoneKind); правило одно на все колонки. */
  phoneKinds: z.array(z.enum(LIST_PHONE_KINDS)).max(LIST_PHONE_KINDS.length).default([...LIST_PHONE_KINDS]),
  /** Отбор строк исходного списка (ListRowFilter). */
  filter: z.object({
    start: z.number().int().min(1).nullable(),
    count: z.number().int().min(1).nullable(),
    cond: z.object({ columnId: Id, value: z.string().max(16) }).nullable(),
  }),
  /** Обязателен, когда список результатов не пуст. */
  targetMode: ListTargetMode.nullable(),
  /**
   * Строка исходного списка, по которой ничего не нашлось или искать нечего (нет значения для отмеченных вариантов
   * поиска), всё равно даёт строку результата — из данных исходного списка (listSourceCells и copies).
   */
  keepUnfound: z.boolean().default(false),
  /** Колонки списка результатов, в которые писать найденное. */
  columns: z.array(Id).min(1).max(50),
  /** Колонка — текстовый список → поле ответа шлюза, значения которого она собирает. */
  mapping: z.record(Id, z.string().max(32)),
  /** Текстовые списки адресов, в которых один адрес в разной записи и полноте сворачивается в один (uniqueAddresses). */
  foldAddrs: z.array(Id).max(50).default([]),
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
  /** Строк, по которым поиск по ФИО оказался неоднозначным (ListAmbiguity): найденное по нему не записано. */
  ambiguous: number;
  /** Строк, записанных из одних данных исходного списка, потому что ничего не нашлось или искать было нечего (keepUnfound). */
  bare: number;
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
  /** Свернуть адреса (ListSearchRequest.foldAddrs); только у текстового списка адресов. */
  fold?: boolean;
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

/** Отмеченные колонки списка результатов, которые поиск может заполнить («неизменяемые» — нет); copies — эти заполняет исходный список. */
export function listResultColumns(
  columns: readonly Pick<ListColumn, 'id' | 'type' | 'locked'>[], chosen: ReadonlySet<string>, mapping: Readonly<Record<string, string>>,
  copies: readonly ListColumnCopy[] = [], foldAddrs: readonly string[] = [],
): ListResultColumn[] {
  const out: ListResultColumn[] = [];
  for (const c of listOpenColumns(columns)) {
    if (!chosen.has(c.id) || copies.some((x) => x.to === c.id)) continue;
    const field = listResultField(c, mapping);
    if (!field) continue;
    const multi = c.type === LIST_TEXTLIST;
    out.push({ id: c.id, field, multi, ...(multi && field === 'addrs' && foldAddrs.includes(c.id) ? { fold: true } : {}) });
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
 * колонку переносятся две, 'locked' — колонка назначения неизменяемая. null — всё в порядке.
 */
export function listCopiesProblem(
  copies: readonly ListColumnCopy[], source: readonly Pick<ListColumn, 'id' | 'type'>[], target: readonly Pick<ListColumn, 'id' | 'type' | 'locked'>[],
): 'column' | 'type' | 'twice' | 'locked' | null {
  const seen = new Set<string>();
  for (const x of copies) {
    const from = source.find((c) => c.id === x.from);
    const to = target.find((c) => c.id === x.to);
    if (!from || !to) return 'column';
    if (to.locked) return 'locked';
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
 * примет (правила parseNameQuery), пропускается, как и телефон не того вида (ListSearchVariant.phoneKinds).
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
    if (v.kind === 'phone' && v.phoneKinds && !v.phoneKinds.includes(listPhoneKind(value))) continue;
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

/**
 * Поиск по атрибутам по одной ячейке (меню ячейки в таблице списка): вид и запрос. null — тип колонки не ищется.
 * Пустой запрос — искать нечем: ячейка пуста, в колонке Telegram ID — ник, ФИО шлюз не примет.
 */
export function listCellQuery(row: ListRow, column: Pick<ListColumn, 'id' | 'type'>): { kind: SearchKindId; value: string } | null {
  if (!Object.hasOwn(LIST_SEARCH_KINDS, column.type)) return null;
  const kind = LIST_SEARCH_KINDS[column.type]!;
  const [q] = listRowQueries(row, [{ id: kind, kind, columns: [column.id], withBday: false, defaultOn: true }]);
  return { kind, value: q?.value ?? '' };
}

/**
 * Поиск в Telegram по ячейке колонки Telegram ID: ID или, в отличие от listCellQuery, ник — их принимает тот раздел.
 * null — колонка другого типа; '' — искать нечем (пусто, ID группы, не похоже на пользователя).
 */
export function listCellTgUser(row: ListRow, column: Pick<ListColumn, 'id' | 'type'>): string | null {
  if (column.type !== 'tgids') return null;
  const user = parseTgUser(row.cells[column.id] ?? '');
  return user ? (user.kind === 'nik' ? `@${user.value}` : user.value) : '';
}

/** Строка исходного списка, отобранная в поиск: её id, номер в списке (с 1) и поиски по ней. */
export interface PlannedListRow {
  id: string;
  pos: number;
  queries: ListRowQuery[];
  /** Ячейки, которые получит каждая найденная по ней строка (copyListCells); нет — переносить нечего. */
  copied?: Record<string, string>;
  /** Её собственные значения, по которым идёт поиск, — ячейками списка результатов (listSourceCells); у старых заданий нет. */
  own?: Record<string, string>;
  /**
   * Строки исходного списка перед ней (after — после неё, только у последней), по которым искать нечего: их данные
   * пишутся в список результатов вместе с ней (keepUnfound). cells — уже с перенесёнными колонками.
   */
  before?: BareListRow[];
  after?: BareListRow[];
}

/** Строка исходного списка, по которой поиска нет: номер в списке (с 1) и ячейки строки результата. */
export interface BareListRow {
  pos: number;
  cells: Record<string, string>;
}

/**
 * Данные исходной строки ячейками списка результатов: значения колонок, по которым идут отмеченные варианты поиска
 * (ФИО, дата рождения, телефон…), — в колонки результата с тем же полем, по тем же правилам, что и найденное поиском.
 */
export function listSourceCells(
  row: ListRow, variants: readonly ListSearchVariant[], source: readonly Pick<ListColumn, 'id' | 'type'>[], cols: readonly ListResultColumn[],
): Record<string, string> {
  const tuple: Partial<Record<LeakField, string[]>> = {};
  for (const id of new Set(variants.flatMap((v) => v.columns))) {
    const field = source.find((c) => c.id === id)?.type;
    const value = (row.cells[id] ?? '').trim();
    if (!value || !isLeakField(field)) continue;
    (tuple[field] ??= []).push(field === 'bdays' ? listDate(value) ?? value : value);
  }
  return aggregateLeakTuples([{ leak: '', tuples: [{ tuple: 0, ...tuple }] }], cols)[0] ?? {};
}

/**
 * Строки исходного списка, по которым пойдёт поиск (rows — в порядке списка): со строки filter.start, проходящие
 * условие допуска и имеющие хотя бы один поиск (значение для отмеченного варианта, пригодное для шлюза).
 * В filter.count входят только такие строки — «искать 20 строк» значит двадцать поисков по строкам, а не двадцать
 * первых строк, среди которых искать может быть не по чему. skipped — сколько строк пропущено по дороге.
 * own — данные для строк «из исходного списка»: колонки исходного списка и колонки результата, которые заполняет
 * поиск. keep (keepUnfound) — строки, прошедшие условие допуска, по которым искать нечего, не пропускаются, а
 * прикрепляются к соседней строке плана (before / after) и в skipped не входят; пустые (нечего записать) — пропускаются.
 */
export function planListRows(
  rows: readonly ListRow[], filter: ListRowFilter, variants: readonly ListSearchVariant[],
  copies: readonly ListColumnCopy[] = [], target: readonly Pick<ListColumn, 'id' | 'type'>[] = [],
  own?: { source: readonly Pick<ListColumn, 'id' | 'type'>[]; cols: readonly ListResultColumn[]; keep: boolean },
): { rows: PlannedListRow[]; skipped: number } {
  const out: PlannedListRow[] = [];
  let skipped = 0;
  /** Строки без поиска, ждущие следующую строку плана. */
  let bare: BareListRow[] = [];
  for (let i = Math.max(0, (filter.start ?? 1) - 1); i < rows.length; i++) {
    if (filter.count !== null && out.length >= filter.count) break;
    const admitted = listRowAdmitted(rows[i]!, filter.cond);
    const queries = admitted ? listRowQueries(rows[i]!, variants) : [];
    const copied = copyListCells(rows[i]!, copies, target);
    const mine = own ? listSourceCells(rows[i]!, variants, own.source, own.cols) : {};
    if (!queries.length) {
      const cells = { ...mine, ...copied };
      if (own?.keep && admitted && Object.keys(cells).length) bare.push({ pos: i + 1, cells });
      else skipped++;
      continue;
    }
    const planned: PlannedListRow = { id: rows[i]!.id, pos: i + 1, queries };
    if (Object.keys(copied).length) planned.copied = copied;
    if (Object.keys(mine).length) planned.own = mine;
    if (bare.length) planned.before = bare;
    bare = [];
    out.push(planned);
  }
  // Строки без поиска после последней строки плана. Плана нет вовсе — искать нечего, и запускать поиск незачем.
  if (bare.length) {
    if (out.length) out.at(-1)!.after = bare;
    else skipped += bare.length;
  }
  return { rows: out, skipped };
}

/** Отмеченные варианты поиска исходного списка (неизвестные id отбрасываются); phoneKinds — какие телефоны искать. */
export function chosenListVariants(
  columns: readonly Pick<ListColumn, 'id' | 'type'>[], ids: readonly string[], phoneKinds: readonly ListPhoneKind[] = LIST_PHONE_KINDS,
): ListSearchVariant[] {
  const want = new Set(ids);
  return listSearchVariants(columns).filter((v) => want.has(v.id)).map((v) => (isPhoneVariant(v) ? { ...v, phoneKinds } : v));
}

/** Вариант поиска по телефону — только к ним применим отбор номеров по виду (ListPhoneKind). */
export const isPhoneVariant = (v: Pick<ListSearchVariant, 'kind'>): boolean => v.kind === 'phone';

/** Вариант поиска по ФИО (с датой рождения или без) — только к ним применимо правило неоднозначности (ListAmbiguity). */
export const isNameVariant = (v: Pick<ListSearchVariant, 'kind'>): boolean => v.kind === 'name';

/** ФИО и дата рождения исходной строки из поиска по ней (listRowQueries): у поиска с датой она в конце запроса. */
export function listQueryPerson(q: Pick<ListRowQuery, 'variant' | 'value'>): { name: string; date: string | null } {
  const dated = q.variant.startsWith('name+bdays:') ? /^(.*) (\d{2}\.\d{2}\.\d{4})$/.exec(q.value) : null;
  return dated ? { name: dated[1]!, date: dated[2]! } : { name: q.value, date: null };
}

/** Колонки исходного списка, которыми можно отмечать обработанные строки, — флаги, кроме неизменяемых. */
export const listMarkColumns = <T extends Pick<ListColumn, 'type' | 'locked'>>(columns: readonly T[]): T[] => listOpenColumns(columns).filter((c) => c.type === 'flag');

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
// текст — без регистра; ФИО сравниваются как наборы слов (nameDistance): порядок слов не важен («Иван Краснов
// Николаевич» = «Краснов Иван Николаевич»), при том же числе слов допускается ошибка записи в 1–2 буквы на всё ФИО
// («Бормотов» = «Борматов»), неполное ФИО совпадает с полным, если все его слова в полном есть («Иванов Иван» и
// «Иванов Иван Иванович»). При прочих равных запись идёт в строку с точно таким же ФИО, а не с похожим.
// Строка сравнивается по самым полным своим написаниям: «Иванов», уже вошедший в строку «Иванов Иван», не делает
// её совместимой со строкой «Иванов Пётр»; даты — в любом из написаний. В колонку-атрибут пишется самое частое значение (у ФИО — самое полное).

interface Variant {
  key: string;
  text: string;
  count: number;
  /** Слова ФИО — разобраны один раз; у прочих полей пусто. */
  tokens: readonly string[];
  /** Все буквы ФИО по алфавиту — для быстрого отсева заведомо разных ФИО (namesApart); у прочих полей пусто. */
  letters: string;
  /** Слова ФИО по алфавиту: одинаковы — это то же ФИО с другим порядком слов. */
  bag: string;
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
  /** Сколько записей утечек в неё сведено. */
  size: number;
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

/** Сколько букв на всё ФИО может быть записано с ошибкой. */
const NAME_TYPOS = 2;
/** Длиннее — это не ФИО, а произвольный текст: перестановки слов не перебираются. */
const NAME_WORDS_MAX = 6;

/**
 * Расстояние правки между словами (вставка, удаление, замена буквы, перестановка двух соседних), если оно не больше
 * max; иначе max + 1.
 */
function editDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2]! + 1);
      cur.push(d);
      if (d < low) low = d;
    }
    if (low > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return Math.min(prev[b.length]!, max + 1);
}

/**
 * Во сколько букв расходятся два слова ФИО; больше NAME_TYPOS — это разные слова. Короткое слово ошибки не
 * прощает («Ян» и «Ия» — разные имена): до 4 букв — только точно, 4–5 букв — одна ошибка.
 * initials — инициал подходит к слову на ту же букву.
 */
function wordDistance(a: string, b: string, initials: boolean): number {
  if (a === b) return 0;
  const short = Math.min(a.length, b.length);
  if (initials && short === 1) return a[0] === b[0] ? 0 : NAME_TYPOS + 1;
  const max = short < 4 ? 0 : short < 6 ? 1 : NAME_TYPOS;
  if (!max) return NAME_TYPOS + 1;
  const d = editDistance(a, b, max);
  return d > max ? NAME_TYPOS + 1 : d;
}

/**
 * Могут ли два написания быть одним ФИО и во сколько букв они расходятся: 0 — те же слова (в любом порядке; неполное
 * ФИО — все его слова есть в полном), 1–2 — при том же числе слов есть ошибка записи, null — разные ФИО.
 * Опечатки у неполного ФИО не допускаются: «Иванов Иван» совпал бы с «Иван Иванович Петров».
 */
export function nameDistance(x: readonly string[], y: readonly string[], initials = false): number | null {
  const [few, many] = x.length <= y.length ? [x, y] : [y, x];
  if (!few.length) return null;
  if (many.length > NAME_WORDS_MAX) return samePrefix(few, many) ? 0 : null;
  const budget = few.length === many.length ? NAME_TYPOS : 0;
  const used: boolean[] = [];
  // Слов немного — перебираются все способы сопоставить слова одного ФИО словам другого.
  const place = (i: number, left: number): number | null => {
    if (i === few.length) return budget - left;
    let best: number | null = null;
    for (let j = 0; j < many.length; j++) {
      if (used[j]) continue;
      const d = wordDistance(few[i]!, many[j]!, initials);
      if (d > left) continue;
      used[j] = true;
      const total = place(i + 1, left - d);
      used[j] = false;
      if (total !== null && (best === null || total < best)) best = total;
      if (best === 0) break;
    }
    return best;
  };
  return place(0, budget);
}

function variantsOf(field: LeakField, values: readonly string[] | undefined): Variants {
  const out: Variants = new Map();
  for (const raw of values ?? []) {
    const text = raw.trim();
    const key = text ? valueKey(field, text) : '';
    if (!key) continue;
    const had = out.get(key);
    if (had) had.count++;
    else {
      const tokens = field === 'names' ? nameTokens(key) : [];
      out.set(key, { key, text, count: 1, tokens, letters: [...tokens.join('')].sort((x, y) => x.charCodeAt(0) - y.charCodeAt(0)).join(''), bag: [...tokens].sort().join(' ') });
    }
  }
  return out;
}

/**
 * nameDistance для вариантов значения, с быстрым отсевом: строк и записей тысячи, а индекса по ФИО нет. Одно ФИО с
 * ошибками в NAME_TYPOS букв отличается от другого набором букв не больше чем на 2 × NAME_TYPOS (замена меняет две
 * буквы набора), а у неполного ФИО все буквы есть в полном — наборы сравниваются слиянием, до первого превышения.
 */
function namesApart(p: Variant, q: Variant): number | null {
  if (p.key === q.key || p.bag === q.bag) return 0;
  const [a, b] = [p.letters, q.letters];
  const limit = p.tokens.length === q.tokens.length ? 2 * NAME_TYPOS : Math.abs(a.length - b.length);
  if (p.tokens.length <= NAME_WORDS_MAX && q.tokens.length <= NAME_WORDS_MAX) {
    if (Math.abs(a.length - b.length) > limit) return null;
    let i = 0;
    let j = 0;
    let diff = 0;
    while (i < a.length && j < b.length) {
      const [x, y] = [a.charCodeAt(i), b.charCodeAt(j)];
      if (x === y) {
        i++;
        j++;
      } else {
        if (++diff > limit) return null;
        if (x < y) i++;
        else j++;
      }
    }
    if (diff + (a.length - i) + (b.length - j) > limit) return null;
  }
  return nameDistance(p.tokens, q.tokens);
}

/**
 * Варианты ФИО, по которым строка сравнивается с другими: неполное написание («Иванов»), когда в строке есть более
 * полное с теми же словами («Иванов Иван»), не в счёт: оно подходит к любому «Иванов …» и связало бы строку с чужой
 * («Иванов Пётр»). Сравнение идёт по самым полным написаниям.
 */
function decisive(g: Group, columnId: string, list: Variants): readonly Variant[] {
  const known = g.names.get(columnId);
  if (known) return known;
  const all = [...list.values()];
  const out = all.filter((v) => !all.some((x) => x.tokens.length > v.tokens.length && namesApart(v, x) !== null));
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

/**
 * Сколько колонок-атрибутов (scalars) совпало; -1 — есть колонка, где значения у обоих есть и они разные. ФИО,
 * совпавшее лишь с опечаткой, считается за полколонки: при прочих равных запись идёт в строку с точно таким же ФИО.
 */
function shared(a: Group, b: Group, scalars: readonly ListResultColumn[]): number {
  let n = 0;
  for (const c of scalars) {
    const x = a.scalar.get(c.id);
    const y = x && b.scalar.get(c.id);
    if (!x || !y) continue;
    if (c.field === 'names') {
      const dy = decisive(b, c.id, y);
      let best: number | null = null;
      for (const p of decisive(a, c.id, x)) {
        for (const q of dy) {
          const d = namesApart(p, q);
          if (d !== null && (best === null || d < best)) best = d;
        }
        if (best === 0) break;
      }
      if (best === null) return -1;
      n += best ? 0.5 : 1;
      continue;
    }
    if (!intersects(x, y)) return -1;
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
  into.size += from.size;
}

function groupOf(t: LeakTuple, cols: readonly ListResultColumn[]): Group | null {
  const g: Group = { scalar: new Map(), multi: new Map(), names: new Map(), size: 1 };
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

/** Слово и оно же без одной буквы (two — и без двух): у слов, расходящихся в столько букв, такие наборы пересекаются. */
function wordNear(t: string, two: boolean): Set<string> {
  const out = new Set([t]);
  // Короткому слову ошибки не прощаются (wordDistance).
  if (t.length < 4) return out;
  for (let i = 0; i < t.length; i++) {
    const one = t.slice(0, i) + t.slice(i + 1);
    out.add(one);
    if (two && t.length >= 6) for (let j = i; j < one.length; j++) out.add(one.slice(0, j) + one.slice(j + 1));
  }
  return out;
}

const longest = (tokens: readonly string[]): string => tokens.reduce((a, b) => (b.length > a.length ? b : a));

// Ключи указателя по ФИО. Два ФИО считаются одним (nameDistance) в трёх случаях, и на каждый — свой вид ключа:
//   «=слово»   — у строки ФИО полнее, чем у записи: все слова записи в нём есть, достаточно любого из них;
//   «<слово»   — у строки ФИО короче: все его слова есть в записи, среди них и самое длинное — под ним оно и лежит;
//   «~k:слово» — слов поровну (k), и каждое расходится со своей парой не больше чем в букву: слово и оно же без
//                одной буквы — достаточно любого слова записи. У ФИО из одного слова обе ошибки могут быть в нём:
//                ключи — и без двух букв;
//   «^k:слова» — слов поровну, обе ошибки в одном слове: остальные слова те же — ФИО без одного слова (по алфавиту);
//   «!слово»   — «ФИО» длиннее NAME_WORDS_MAX слов сравнивается только по началу: первое слово.
function nameKeys(v: Variant): readonly string[] {
  const known = nameKeysOf.get(v);
  if (known) return known;
  const k = v.tokens.length;
  const keys: string[] = [];
  if (k > NAME_WORDS_MAX) keys.push(`!${v.tokens[0]}`);
  else if (k) {
    keys.push(`<${longest(v.tokens)}`, ...restKeys(v.tokens));
    for (const t of new Set(v.tokens)) {
      keys.push(`=${t}`);
      for (const x of wordNear(t, k === 1)) keys.push(`~${k}:${x}`);
    }
  }
  nameKeysOf.set(v, keys);
  return keys;
}

/** Ключи «^»: ФИО без одного слова, слова по алфавиту; у ФИО из одного слова таких нет. */
function restKeys(tokens: readonly string[]): string[] {
  if (tokens.length < 2) return [];
  const sorted = [...tokens].sort();
  return [...new Set(sorted.map((_, i) => `^${tokens.length}:${sorted.filter((_w, j) => j !== i).join(' ')}`))];
}

// Ключи считаются один раз на написание: строка перезаписывается в указатель при каждом слиянии.
const nameKeysOf = new WeakMap<Variant, readonly string[]>();
const nameLookupOf = new WeakMap<Variant, NameLookup>();

/**
 * Где искать строки с тем же ФИО. Те же слова (в любом порядке, неполное ФИО): все ключи all и любой один из same.
 * С ошибкой записи — ещё все ключи rest и ключи любого одного набора near.
 */
interface NameLookup {
  all: readonly string[];
  same: readonly string[];
  rest: readonly string[];
  near: readonly (readonly string[])[];
}

function nameLookup(v: Variant): NameLookup {
  const known = nameLookupOf.get(v);
  if (known) return known;
  const k = v.tokens.length;
  const first = v.tokens[0];
  const words = [...new Set(v.tokens)];
  const look: NameLookup = !k ? { all: [], same: [], rest: [], near: [] }
    : k > NAME_WORDS_MAX ? { all: [`!${first}`, `=${first}`], same: [], rest: [], near: [] }
    : {
        all: [`!${first}`, ...words.map((t) => `<${t}`)],
        same: words.map((t) => `=${t}`),
        rest: restKeys(v.tokens),
        near: words.map((t) => [...wordNear(t, k === 1)].map((x) => `~${k}:${x}`)),
      };
  nameLookupOf.set(v, look);
  return look;
}

/**
 * Указатель строк по значениям колонок-атрибутов: с какими строками запись вообще может совпасть. Без него каждая
 * запись сравнивалась бы с каждой строкой, и тысячи записей занимали бы сервер на секунды. Строка годится записи,
 * если в каждой колонке у неё либо нет значения, либо есть общее; для отбора берётся колонка, по которой таких строк
 * меньше всего, остальные проверяет shared(). ФИО — по ключам nameKeys / nameLookup: они находят и ФИО с другим
 * порядком слов, и с ошибкой записи.
 */
class GroupIndex {
  private byKey = new Map<string, Map<string, Set<Group>>>();
  private empty = new Map<string, Set<Group>>();
  /** Все строки указателя. */
  private all = new Set<Group>();

  constructor(private scalars: readonly ListResultColumn[]) {
    for (const c of scalars) {
      this.byKey.set(c.id, new Map());
      this.empty.set(c.id, new Set());
    }
  }

  /** Ключи, под которыми строка записана в указатель колонки. */
  private keys(c: ListResultColumn, list: Variants): Iterable<string> {
    return c.field === 'names' ? [...list.values()].flatMap(nameKeys) : list.keys();
  }

  /** Новая строка или строка, в которую влилась другая: значения у строки только прибавляются. */
  add(g: Group): void {
    this.all.add(g);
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
    this.all.delete(g);
    for (const c of this.scalars) {
      this.empty.get(c.id)!.delete(g);
      const list = g.scalar.get(c.id);
      if (list) for (const key of this.keys(c, list)) this.byKey.get(c.id)!.get(key)?.delete(g);
    }
  }

  /**
   * Строки, среди которых все совместимые с g; null — отобрать нечем: перебирать надо все. Могут повторяться.
   * sameNames — только строки, у которых ФИО из тех же слов (без ошибок записи), и пустые.
   */
  candidates(g: Group, sameNames = false): Set<Group>[] | null {
    let best: Set<Group>[] | null = null;
    let size = Infinity;
    for (const c of this.scalars) {
      const list = g.scalar.get(c.id);
      if (!list) continue;
      const map = this.byKey.get(c.id)!;
      const sets = [this.empty.get(c.id)!];
      const take = (keys: Iterable<string>) => {
        for (const key of keys) {
          const set = map.get(key);
          if (set?.size) sets.push(set);
        }
      };
      const count = (keys: readonly string[]): number => keys.reduce((sum, key) => sum + (map.get(key)?.size ?? 0), 0);
      if (c.field !== 'names') take(list.keys());
      else {
        for (const v of list.values()) {
          const look = nameLookup(v);
          take(look.all);
          // Из ключей «хватит любого» берётся тот, по которому строк меньше.
          if (look.same.length) take([look.same.reduce((x, y) => (count([y]) < count([x]) ? y : x))]);
          if (sameNames) continue;
          take(look.rest);
          if (look.near.length) take(look.near.reduce((x, y) => (count(y) < count(x) ? y : x)));
        }
      }
      const n = sets.reduce((sum, s) => sum + s.size, 0);
      if (n < size) [best, size] = [sets, n];
    }
    // Наборы пересекаются (у ФИО — особенно: одна строка лежит под многими ключами): отбор, в котором строк с
    // повторами больше, чем их всего, хуже простого перебора.
    return size > this.all.size ? null : best;
  }
}

/** Могут ли два написания ФИО быть одним человеком: как при свёртке (nameDistance), но инициал подходит к слову на ту же букву. */
const sameNameWords = (x: readonly string[], y: readonly string[]): boolean => nameDistance(x, y, true) !== null;

/**
 * Один ли человек в ответе на поиск по ФИО (с датой рождения или без). Считаются варианты «ФИО + дата рождения»:
 *   none   — ничего не найдено;
 *   single — вариант один: дата рождения во всех записях одна, а ФИО записей с датой не противоречат друг другу
 *            (другой порядок слов, ошибка в 1–2 буквы, неполное ФИО и инициалы подходят к полному);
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
    return [{ ...t, names: list.map((n) => (sameNameWords(words(n), full.words) && nameDistance(words(n), full.words) === null ? full.text : n)) }];
  };
  return { state: 'single', leaks: leaks.map((card) => ({ ...card, tuples: (card.tuples ?? []).flatMap(own) })) };
}

/** Ячейки строки результата, составленной из исходного списка (ФИО и дата рождения), — по тем же правилам, что и найденное поиском. */
export const listPersonCells = (person: { name: string; date: string | null }, cols: readonly ListResultColumn[]): Record<string, string> =>
  aggregateLeakTuples([{ leak: '', tuples: [{ tuple: 0, names: [person.name], ...(person.date ? { bdays: [person.date] } : {}) }] }], cols)[0] ?? {};

/**
 * Записи утечек → строки списка результатов (ячейки по id колонки). leaks — всё найденное по одной строке
 * исходного списка; одна и та же запись (утечка + номер), пришедшая из двух поисков, учитывается один раз.
 * one — наборы записей, о каждом из которых известно, что это один человек (singlePerson): набор даёт одну строку,
 * даже если его записи противоречат друг другу (два ИНН) — в колонку-атрибут тогда идёт самое частое значение.
 * Остальные записи присоединяются к такой строке по обычным правилам.
 * scan — для тестов: без указателя строк, полным перебором; итог обязан быть тем же.
 */
export function aggregateLeakTuples(
  leaks: readonly LeakCard[], cols: readonly ListResultColumn[], opts: { one?: readonly (readonly LeakCard[])[]; scan?: boolean } = {},
): Record<string, string>[] {
  return foldLeakTuples(leaks, cols, opts).map((x) => x.cells);
}

/**
 * Одна строка из найденного — для записи в саму строку исходного списка: значения не смешиваются из противоречащих
 * друг другу записей (это могут быть разные люди), берётся строка свёртки, где заполнено больше колонок, при равенстве —
 * подтверждённая большим числом записей, затем более ранняя. null — писать нечего.
 */
export function bestLeakRow(leaks: readonly LeakCard[], cols: readonly ListResultColumn[], one: readonly (readonly LeakCard[])[] = []): Record<string, string> | null {
  let best: { cells: Record<string, string>; size: number } | null = null;
  const filled = (x: { cells: Record<string, string> }) => Object.keys(x.cells).length;
  for (const x of foldLeakTuples(leaks, cols, { one })) {
    if (!best || filled(x) > filled(best) || (filled(x) === filled(best) && x.size > best.size)) best = x;
  }
  return best?.cells ?? null;
}

/**
 * Что записать в строку списка из найденного: заполненная колонка-атрибут остаётся как есть, в текстовый список
 * дописываются значения, которых в нём ещё нет (fold — со свёрткой адресов). Только изменившиеся ячейки; повтор с тем
 * же найденным ничего не меняет.
 */
export function fillListCells(cells: Readonly<Record<string, string>>, found: Readonly<Record<string, string>>, cols: readonly ListResultColumn[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of cols) {
    const now = cells[c.id] ?? '';
    const next = found[c.id] ?? '';
    if (!next || (now && !c.multi)) continue;
    let value = next;
    if (now) {
      const items = textListItems(now);
      const known = new Set(items.map((v) => valueKey(c.field, v)));
      const fresh = textListItems(next).filter((v) => !known.has(valueKey(c.field, v)));
      if (!fresh.length) continue;
      value = joinTextList(c.fold ? uniqueAddresses([...items, ...fresh]) : [...items, ...fresh]);
    }
    if (value !== now) out[c.id] = value;
  }
  return out;
}

function foldLeakTuples(
  leaks: readonly LeakCard[], cols: readonly ListResultColumn[], { one = [], scan = false }: { one?: readonly (readonly LeakCard[])[]; scan?: boolean },
): { cells: Record<string, string>; size: number }[] {
  const seen = new Set<string>();
  const tuples: Group[] = [];
  for (const person of one) {
    let whole: Group | null = null;
    for (const card of person) for (const t of card.tuples ?? []) {
      const id = `${card.leak}\n${t.tuple}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const g = groupOf(t, cols);
      if (!g) continue;
      if (whole) merge(whole, g);
      else whole = g;
    }
    if (whole) tuples.push(whole);
  }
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
  const candidates = (g: Group, sameNames = false): Iterable<Iterable<Group>> => (scan ? null : index.candidates(g, sameNames)) ?? [order.keys()];
  /** У записи из колонок-атрибутов — одно ФИО. */
  const nameOnly = (g: Group): boolean => g.scalar.size === 1 && scalars.some((c) => c.field === 'names' && g.scalar.has(c.id));
  /** Строка → её номер по порядку появления; после слияния двух строк остаётся меньший. */
  const order = new Map<Group, number>();
  for (const t of tuples) {
    let best: Group | null = null;
    let bestScore = -1;
    // Запись с одним ФИО сначала ищет строку с ФИО из тех же слов: такая строка лучше любой похожей (целая колонка
    // против половины), и перебирать похожие — а с частым именем это почти все строки — уже не нужно.
    for (const sameNames of !scan && nameOnly(t) ? [true, false] : [false]) {
      for (const set of candidates(t, sameNames)) for (const g of set) {
        const n = shared(g, t, scalars);
        if (n < 0) continue;
        const score = n * 1000 + Math.min(999, sharedMulti(g, t));
        if (score > bestScore || (score === bestScore && order.get(g)! < order.get(best!)!)) {
          best = g;
          bestScore = score;
        }
      }
      if (bestScore >= 1000) break;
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
    for (const set of candidates(g)) for (const x of set) {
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
        if (!list) continue;
        // Элемент длиннее ячейки в список не попал бы — обрезается.
        const items = [...list.values()].map((v) => v.text.slice(0, LIST_MAX_CELL));
        cells[c.id] = joinTextList(c.fold ? uniqueAddresses(items) : items);
      } else {
        const list = g.scalar.get(c.id);
        if (list) cells[c.id] = pick(list);
      }
    }
    return { cells, size: g.size };
  }).filter((x) => Object.keys(x.cells).length > 0);
}
