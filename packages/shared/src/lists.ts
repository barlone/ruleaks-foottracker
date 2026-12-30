import { z } from 'zod';
import { ATTR_TYPES, attrTypeLabel } from './attrTypes.ts';
import { DossierVisibility, Id, Share, Tag, type ListTemplate } from './domain.ts';
import { newId } from './id.ts';
import { FIELD_TO_KIND, normalizeQuery, type SearchKindId } from './search.ts';

// Списки («пакетные операции»): именованная таблица из одной или нескольких колонок. У колонки — тип: атрибут
// (те же ключи, что у атрибутов досье, — ATTR_TYPES) или вспомогательный: текст без типа, текстовый список, флаг,
// цветовая метка, PIndex. Значение ячейки — всегда строка: у флага '1' / '', у цветовой метки '#rrggbb' / '', у
// текстового списка — его элементы через «; », у PIndex — целое число со знаком. Заливка ячейки цветом хранится рядом со
// значением, в той же строке, под ключом listFillKey(id колонки).

/** Вспомогательные типы колонок (не атрибуты). */
export const LIST_AUX_TYPES = [
  { key: 'text', label: 'Текст' },
  { key: 'textlist', label: 'Текстовый список' },
  { key: 'flag', label: 'Флаг' },
  { key: 'color', label: 'Цветовая метка' },
  { key: 'pindex', label: 'PIndex' },
] as const;

export type ListAuxType = (typeof LIST_AUX_TYPES)[number]['key'];

const AUX_LABELS: Readonly<Record<string, string>> = Object.fromEntries(LIST_AUX_TYPES.map((x) => [x.key, x.label]));
const COLUMN_TYPE_KEYS = new Set<string>([...ATTR_TYPES.map((x) => x.key), ...LIST_AUX_TYPES.map((x) => x.key)]);

export const isListAuxType = (type: string): type is ListAuxType => Object.hasOwn(AUX_LABELS, type);

/** Подпись типа колонки (русская; интерфейс переводит её там, где показывает). */
export const listColumnTypeLabel = (type: string): string => (Object.hasOwn(AUX_LABELS, type) ? AUX_LABELS[type] : undefined) ?? attrTypeLabel(type) ?? type;

export const LIST_MAX_COLUMNS = 50;
export const LIST_MAX_ROWS = 100_000;
export const LIST_MAX_CELL = 2000;

export const ListColumn = z.object({
  id: Id,
  /** Своё название колонки; пустое — показывается подпись типа. */
  title: z.string().trim().max(64),
  type: z.string().refine((v) => COLUMN_TYPE_KEYS.has(v), 'BAD_COLUMN_TYPE'),
  /**
   * «Неизменяемая»: значения колонки нельзя ни править, ни заполнять (руками, вставкой, импортом, поиском списком);
   * строку удалить можно. У обычной колонки ключа нет.
   */
  locked: z.boolean().optional(),
});

export const ListRow = z.object({
  id: Id,
  /** id колонки → значение, listFillKey(id) → цвет заливки; пустые значения не хранятся. */
  cells: z.record(Id, z.string().max(LIST_MAX_CELL)),
});

export const DataList = z.object({
  id: Id,
  ownerId: Id,
  title: z.string().min(1).max(256),
  descriptionMd: z.string().max(100_000),
  tags: z.array(Tag).max(50),
  visibility: DossierVisibility,
  /** Токен публичной ссылки (как у досье). */
  publicToken: z.string().nullable(),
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

/** Правка одной ячейки; columnId = listFillKey(id колонки) — её заливки. */
export const ListCellEdit = z.object({ rowId: Id, columnId: Id, value: z.string().max(LIST_MAX_CELL) });
export type ListCellEdit = z.infer<typeof ListCellEdit>;

/** Колонки, в которые можно писать, — все, кроме «неизменяемых». */
export const listOpenColumns = <C extends Pick<ListColumn, 'locked'>>(columns: readonly C[]): C[] => columns.filter((c) => !c.locked);

/** Название колонки, как его видит пользователь: своё или подпись типа. */
export const listColumnTitle = (c: Pick<ListColumn, 'title' | 'type'>): string => c.title || listColumnTypeLabel(c.type);

/**
 * Типы колонок, по значениям которых умеет искать «Поиск списком», и вид поиска по атрибутам для каждого: атрибуты,
 * из которых можно «провалиться» в поиск (FIELD_TO_KIND), плюс VIN и адреса регистрации и проживания. Дата рождения
 * сама по себе не ищется — только вместе с ФИО; адрес рождения — обычно один населённый пункт, а поиску по адресу
 * нужны улица и дом.
 */
export const LIST_SEARCH_KINDS: Readonly<Record<string, SearchKindId>> = {
  ...(FIELD_TO_KIND as Record<string, SearchKindId>),
  vins: 'vin',
  addrs: 'addr',
  regaddrs: 'addr',
  liveaddrs: 'addr',
};

/** Колонки списка, по которым может идти «Поиск списком». */
export const listSearchColumns = <C extends Pick<ListColumn, 'type'>>(columns: readonly C[]): C[] =>
  columns.filter((c) => Object.hasOwn(LIST_SEARCH_KINDS, c.type));

/**
 * Условие допуска строки к «Поиску списком» — по колонке флага или цветовой метки: 'set' — флаг поднят / метка
 * любого цвета, 'unset' — флаг снят / метки нет, '#rrggbb' — метка этого цвета (только у цветовой метки).
 */
export interface ListRowCondition {
  columnId: string;
  value: 'set' | 'unset' | string;
}

/**
 * Какие строки исходного списка идут в поиск: начиная со строки start (с 1, по порядку в списке; null — с первой)
 * берутся строки, проходящие условие и имеющие значение хотя бы для одного отмеченного варианта поиска, пока их
 * не наберётся count (null — до конца списка). Отбор делает planListRows (listSearch.ts).
 */
export interface ListRowFilter {
  start: number | null;
  count: number | null;
  cond: ListRowCondition | null;
}

export const LIST_ROW_FILTER_ALL: ListRowFilter = { start: null, count: null, cond: null };

/** Колонки, которые могут быть условием допуска строки: флаги и цветовые метки. */
export const listConditionColumns = <C extends Pick<ListColumn, 'type'>>(columns: readonly C[]): C[] =>
  columns.filter((c) => c.type === 'flag' || c.type === 'color');

/** Проходит ли строка условие допуска (условие по удалённой колонке не пропускает ничего). */
export function listRowAdmitted(row: ListRow, cond: ListRowCondition | null): boolean {
  if (!cond) return true;
  const v = row.cells[cond.columnId] ?? '';
  if (cond.value === 'set') return v !== '';
  if (cond.value === 'unset') return v === '';
  return v.toLowerCase() === cond.value.toLowerCase();
}

/**
 * Вариант «Поиска списком»: вид поиска по атрибутам и колонки, из которых для каждой строки берётся запрос.
 * columns[0] — колонка самого значения; у «ФИО + дата рождения» вторая — дата рождения (запрос «ФИО ДД.ММ.ГГГГ»).
 */
export interface ListSearchVariant {
  /** Устойчивый ключ варианта: «вид:колонка» или «name+bdays:колонка ФИО:колонка даты». */
  id: string;
  kind: SearchKindId;
  columns: string[];
  /** ФИО вместе с датой рождения из второй колонки. */
  withBday: boolean;
  /**
   * Включён ли вариант изначально: ФИО без даты — нет, если есть вариант с датой (с ней совпадений меньше; вместе с
   * ним «без даты» ищет только по строкам, где даты нет).
   */
  defaultOn: boolean;
  /** Поиск по телефону: какие номера искать (ListPhoneKind); нет — любые. Ставит chosenListVariants. */
  phoneKinds?: readonly ListPhoneKind[];
}

/** Вид телефона в «Поиске списком»: мобильный РФ (+79…) или стационарный — любой другой номер. */
export type ListPhoneKind = (typeof LIST_PHONE_KINDS)[number];
export const LIST_PHONE_KINDS = ['mobile', 'landline'] as const;

/** Вид номера из ячейки в любой записи («8 (916)…», «916…») — по тому, каким он уйдёт в шлюз (normalizeQuery). */
export const listPhoneKind = (value: string): ListPhoneKind => (/^79\d{9}$/.test(normalizeQuery('phone', value)) ? 'mobile' : 'landline');

/**
 * Все варианты поиска по колонкам списка: по каждой колонке поискового типа — свой вид поиска, и для каждой пары
 * «колонка ФИО + колонка даты рождения» — поиск по ФИО с датой. Порядок — как колонки в списке, пары ФИО + дата —
 * перед ФИО без даты.
 */
export function listSearchVariants(columns: readonly Pick<ListColumn, 'id' | 'type'>[]): ListSearchVariant[] {
  const bdays = columns.filter((c) => c.type === 'bdays');
  const out: ListSearchVariant[] = [];
  for (const c of listSearchColumns(columns)) {
    const kind = LIST_SEARCH_KINDS[c.type]!;
    if (kind === 'name') {
      for (const b of bdays) out.push({ id: `name+bdays:${c.id}:${b.id}`, kind, columns: [c.id, b.id], withBday: true, defaultOn: true });
    }
    out.push({ id: `${kind}:${c.id}`, kind, columns: [c.id], withBday: false, defaultOn: !(kind === 'name' && bdays.length) });
  }
  return out;
}

const COLOR_RE = /^#[0-9a-f]{6}$/i;

/** Тип колонки PIndex (пользователя, а не отдельного текста): целое со знаком или ничего; ячейка сама заливается цветом значения. */
export const LIST_PINDEX = 'pindex';

/** Цвета PIndex от самого отрицательного к самому положительному; они же — цвета оценок −3…3 одного текста. */
const PINDEX_COLORS = ['#ff0000', '#c00000', '#f4b6b6', '#a9bccf', '#c0dcc0', '#008000', '#00ff00'] as const;

/** Цвет оценки одного текста (−3…3). */
export const pindexClassColor = (cls: number): string => PINDEX_COLORS[Math.min(3, Math.max(-3, cls)) + 3]!;

/** Цвет значения PIndex: чем дальше от нуля, тем ярче; красные — отрицательные, зелёные — положительные. */
export function pindexColor(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) return undefined;
  const step = Math.abs(n) >= 500 ? 3 : Math.abs(n) >= 100 ? 2 : 1;
  return pindexClassColor(Math.sign(n) * step);
}

/** Палитра ручной заливки. */
export const LIST_FILL_COLORS = ['#ff0000', '#ff8080', '#ffbfff', '#a6caf0', '#c0dcc0', '#008000', '#00ff00', '#ffff00', '#ffff80', '#00ffff', '#a78bfa', '#94a3b8'] as const;

const FILL_PREFIX = 'fill:';

/** Ключ, под которым в строке лежит цвет заливки ячейки этой колонки. */
export const listFillKey = (columnId: string): string => FILL_PREFIX + columnId;

/** Можно ли залить ячейку вручную: у метки цвет — само значение, у PIndex он следует из значения. */
export const listFillable = (type: string): boolean => type !== 'color' && type !== LIST_PINDEX;

/** Тип значения под этим ключом строки: у id колонки — её тип, у заливки — цвет; undefined — такому ключу не место. */
export function listCellType(columns: readonly Pick<ListColumn, 'id' | 'type'>[], key: string): string | undefined {
  if (!key.startsWith(FILL_PREFIX)) return columns.find((c) => c.id === key)?.type;
  const column = columns.find((c) => listFillKey(c.id) === key);
  return column && listFillable(column.type) ? 'color' : undefined;
}

/** Каким цветом показать ячейку; undefined — без заливки. */
export const listCellFill = (row: Pick<ListRow, 'cells'>, column: Pick<ListColumn, 'id' | 'type'>): string | undefined =>
  column.type === LIST_PINDEX ? pindexColor(row.cells[column.id]) : listFillable(column.type) ? row.cells[listFillKey(column.id)] : undefined;

/** Цвет текста, читаемый на заливке (контраст по WCAG). */
export function listFillInk(fill: string): '#000000' | '#ffffff' {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(fill.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000000' : '#ffffff';
}

/** «+20», «−1» (с настоящим минусом), «007» → «20», «-1», «7»; не целое (или длиннее 9 цифр) — ''. То же правило — в SQL saveColumns (adapters/postgres/lists.ts). */
function pindexValue(text: string): string {
  const v = text.trim().replace(/[−–]/g, '-');
  return /^[+-]?\d{1,9}$/.test(v) ? String(Number(v)) : '';
}

/** Текст есть, но для колонки этого типа он не годится (сейчас — только PIndex): записался бы как пустой. */
export const listCellInvalid = (type: string, text: string): boolean => type === LIST_PINDEX && !!text.trim() && !pindexValue(text);

/** Тип колонки «Текстовый список»: несколько уникальных текстовых значений в одной ячейке. */
export const LIST_TEXTLIST = 'textlist';

/**
 * Элементы текстового списка из значения ячейки: разделитель — «;» (и перевод строки: многострочная ячейка Excel,
 * поле правки), края обрезаются, пустые и повторные элементы пропускаются. Порядок — как в значении.
 */
export function textListItems(value: string): string[] {
  const out: string[] = [];
  if (!value) return out;
  const seen = new Set<string>();
  for (const part of value.split(/[;\n]/)) {
    const v = part.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

/** Сколько элементов в ячейке текстового списка (быстрый путь — без разбора, когда разделителей нет). */
export const textListCount = (value: string | undefined): number =>
  !value ? 0 : value.includes(';') || value.includes('\n') ? textListItems(value).length : 1;

/** Текст одного элемента: «;» в нём быть не может (это разделитель) — заменяется запятой. */
export const textListItemText = (text: string): string => text.replace(/;/g, ',');

/** Элементы → значение ячейки; не помещающиеся в предел длины ячейки отбрасываются целиком. */
export function joinTextList(items: readonly string[]): string {
  let out = '';
  for (const item of items) {
    const next = out ? `${out}; ${item}` : item;
    if (next.length > LIST_MAX_CELL) break;
    out = next;
  }
  return out;
}

/**
 * Значение ячейки в виде, в каком оно хранится: флаг — '1' / '', метка — цвет / '', текстовый список — уникальные
 * элементы через «; », остальное — текст без краёв.
 */
export function normalizeListCell(type: string, value: string): string {
  if (type === 'flag') return value === '1' ? '1' : '';
  if (type === 'color') return COLOR_RE.test(value) ? value.toLowerCase() : '';
  if (type === LIST_PINDEX) return pindexValue(value);
  const text = value.replace(/\r\n?/g, '\n');
  if (type === LIST_TEXTLIST) return joinTextList(textListItems(text).map((v) => v.slice(0, LIST_MAX_CELL)));
  return text.trim().slice(0, LIST_MAX_CELL);
}

/** Не помещается ли значение в ячейку целиком: normalizeListCell отбросит часть текста. */
export function listCellCut(type: string, value: string): boolean {
  // «;» и перевод строки между элементами списка превращаются в «; » — длиннее не больше чем вдвое.
  if (type === 'flag' || type === 'color' || type === LIST_PINDEX || value.length * 2 <= LIST_MAX_CELL) return false;
  const text = value.replace(/\r\n?/g, '\n');
  return (type === LIST_TEXTLIST ? textListItems(text).join('; ') : text.trim()).length > LIST_MAX_CELL;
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
    const type = listCellType(columns, e.columnId);
    if (type === undefined) continue;
    const v = normalizeListCell(type, e.value);
    if (v) cells[e.columnId] = v;
    else delete cells[e.columnId];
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

/** Колонки, ставшие PIndex из текста или атрибута: подходящие значения остаются, прочие стираются. */
export function pindexedListColumns(before: readonly ListColumn[], after: readonly ListColumn[]): ListColumn[] {
  const was = new Map(before.map((c) => [c.id, c.type]));
  return after.filter((c) => c.type === LIST_PINDEX && was.has(c.id) && was.get(c.id) !== LIST_PINDEX && !isMarkType(was.get(c.id)!));
}

/**
 * Ключи строк, которые при такой смене структуры стираются целиком: значения и заливка удалённых колонок, значения
 * колонок, сменивших тип на флаг / метку или с них, и заливка колонок, у которых её больше не бывает.
 */
export function droppedListKeys(before: readonly ListColumn[], after: readonly ListColumn[]): string[] {
  const kept = new Set(after.map((c) => c.id));
  return [
    ...before.filter((c) => !kept.has(c.id)).flatMap((c) => [c.id, listFillKey(c.id)]),
    ...retypedListColumns(before, after).map((c) => c.id),
    ...after.filter((c) => !listFillable(c.type) && before.some((b) => b.id === c.id && listFillable(b.type))).map((c) => listFillKey(c.id)),
  ];
}

/**
 * Строки после смены структуры: стираются droppedListKeys, а в колонках, ставших PIndex, — всё, кроме целых чисел.
 * Смена между текстом и типами атрибутов значения не трогает.
 */
export function rowsForColumns(rows: readonly ListRow[], before: readonly ListColumn[], after: readonly ListColumn[]): ListRow[] {
  const dropped = new Set(droppedListKeys(before, after));
  const pindexed = new Set(pindexedListColumns(before, after).map((c) => c.id));
  if (!dropped.size && !pindexed.size) return [...rows];
  return rows.map((r) => ({
    ...r,
    cells: Object.fromEntries(Object.entries(r.cells).map(([key, v]) => [key, dropped.has(key) ? '' : pindexed.has(key) ? pindexValue(v) : v]).filter(([, v]) => v)),
  }));
}

/** Колонки шаблона структуры; тип, которого больше нет в справочнике, отбрасывается вместе с колонкой. */
export const listTemplateColumns = (template: Pick<ListTemplate, 'columns'>) => template.columns.filter((c) => COLUMN_TYPE_KEYS.has(c.type));

/**
 * Структура по шаблону. Колонка, совпавшая с шаблонной видимым названием (titleOf) и типом, остаётся собой — тот же id,
 * значит и те же данные. replace — ровно колонки шаблона в его порядке; append — нынешние и недостающие в конце.
 */
export function applyListTemplate(
  columns: readonly ListColumn[],
  template: Pick<ListTemplate, 'columns'>,
  mode: 'replace' | 'append',
  titleOf: (c: Pick<ListColumn, 'title' | 'type'>) => string,
): ListColumn[] {
  const free = [...columns];
  const key = (c: Pick<ListColumn, 'title' | 'type'>) => `${c.type}\n${titleOf(c).trim().toLowerCase()}`;
  const added: ListColumn[] = [];
  const result = listTemplateColumns(template).map((c) => {
    const at = free.findIndex((x) => key(x) === key(c));
    if (at >= 0) return free.splice(at, 1)[0]!;
    const column = { id: newId(), title: c.title, type: c.type };
    added.push(column);
    return column;
  });
  return mode === 'replace' ? result : [...columns, ...added];
}

/** Закрыта ли кавычка, открытая в начале ячейки: дальше есть кавычка (не удвоенная), за которой конец ячейки. Место этой кавычки или -1. */
function quoteEnd(s: string, open: number, delimiter: string): number {
  for (let i = s.indexOf('"', open + 1); i >= 0; i = s.indexOf('"', i + 1)) {
    if (s[i + 1] === '"') i++;
    else return i + 1 === s.length || s[i + 1] === delimiter || s[i + 1] === '\n' ? i : -1;
  }
  return -1;
}

/**
 * Таблица текстом (CSV, TSV) → строки ячеек. Ячейка в кавычках может быть многострочной и содержать разделитель,
 * кавычка внутри неё удвоена; кавычка, которая ячейку не выделяет (ООО "Ромашка"), — обычный знак. Концы строк уже \n.
 * maxRows — разобрать не больше стольких строк; next — откуда продолжать (from), -1 — текст кончился.
 */
export function parseDelimited(s: string, delimiter: string, { from = 0, maxRows = Infinity }: { from?: number; maxRows?: number } = {}): { rows: string[][]; next: number } {
  const rows: string[][] = [];
  let row: string[] = [];
  let i = from;
  while (i < s.length) {
    const close = s[i] === '"' ? quoteEnd(s, i, delimiter) : -1;
    let end = close + 1;
    if (close >= 0) row.push(s.slice(i + 1, close).replaceAll('""', '"'));
    else {
      end = i;
      while (end < s.length && s[end] !== delimiter && s[end] !== '\n') end++;
      row.push(s.slice(i, end));
    }
    i = end + 1;
    if (s[end] === delimiter) {
      // Разделитель в самом конце текста: за ним ещё одна, пустая ячейка.
      if (i >= s.length) row.push('');
      else continue;
    }
    rows.push(row);
    row = [];
    if (rows.length >= maxRows) break;
  }
  return { rows, next: i < s.length ? i : -1 };
}

/** Таблица из буфера обмена (Excel, Google Таблицы — TSV; одна колонка — строки). */
export const parseClipboardTable = (text: string): string[][] => parseDelimited(text.replace(/\r\n?/g, '\n'), '\t').rows;
