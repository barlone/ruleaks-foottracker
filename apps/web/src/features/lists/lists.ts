import { useMemo, useState } from 'react';
import { LIST_MAX_ROWS, LIST_PINDEX, applyListCells, listColumnTypeLabel, type LeakField, type ListCellEdit, type ListColumn, type ListRow } from '@ft/shared';
import { trpc, type RouterOutputs } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { toast } from '../../lib/toast.ts';
import { locale, t } from '../../lib/i18n.ts';
import { useRowQueue, useRowsPending } from './rowQueue.ts';

// Общее для страниц раздела «Списки»: подписи колонок, ширины, правка строк с оптимистичным обновлением.

export type ListData = RouterOutputs['lists']['get'];

/** Подпись типа колонки на языке интерфейса. */
export const columnTypeLabel = (type: string) => t(listColumnTypeLabel(type));

/** Название колонки на языке интерфейса: своё или подпись типа. */
export const columnTitle = (c: Pick<ListColumn, 'title' | 'type'>) => c.title || columnTypeLabel(c.type);

// ---------- Ширины колонок таблицы данных ----------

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

/** Ширина знака моноширинного шрифта ячеек (JetBrains Mono, 14 px) и поля ячейки по горизонтали, px. */
const CHAR_W = 8.4;
const CELL_PAD = 24;
export const COLUMN_MIN_W = 64;
export const COLUMN_MAX_W = 900;

/** Ширина колонки по типу, px — под типичное значение: дата и номер узкие, ФИО шире, адрес и текст — самые широкие. */
const TYPE_WIDTHS: Readonly<Record<string, number>> = {
  names: 300, bdays: 124, ddays: 124, regdates: 124, inns: 156, snilss: 148, pasps: 140, forpasps: 132, bsvids: 156, ogrnips: 172,
  phones: 136, emails: 240, niks: 168, tgids: 132, skypes: 168, weblinks: 320, ips: 152, plates: 124, vehicles: 260, vins: 184,
  bankcards: 196, works: 320, positions: 260, orgs: 320, educs: 320, geolocs: 220, milpns: 124, milranks: 168, milposs: 240,
  milunits: 260, pbnames: 260, addrs: 420, regaddrs: 420, liveaddrs: 420, birthaddrs: 320, infos: 380,
};

const clampWidth = (px: number) => Math.round(Math.min(COLUMN_MAX_W, Math.max(COLUMN_MIN_W, px)));

/**
 * Ширина колонки таблицы данных по её типу, px. Текст и текстовый список своего типа значений не имеют — для них
 * он угадывается по названию («Телефоны» — как телефон, «Адреса» — как адрес). Название колонки в шапке тоже
 * должно помещаться, если оно не слишком длинное.
 */
export function columnWidth(c: Pick<ListColumn, 'type' | 'title'>): number {
  if (c.type === 'flag' || c.type === 'color' || c.type === LIST_PINDEX) return 104;
  const typed = c.type === 'text' || c.type === 'textlist' ? TYPE_WIDTHS[guessListField(c.title)] ?? 240 : TYPE_WIDTHS[c.type] ?? 176;
  const title = Math.min(260, columnTitle(c).length * 8.5 + 48);
  return clampWidth(Math.max(typed, title));
}

/** Ширина колонки по содержимому: самое длинное значение (у текстового списка — элемент) помещается целиком, px. */
export function fitColumnWidth(c: Pick<ListColumn, 'id' | 'type' | 'title'>, rows: readonly ListRow[]): number {
  if (c.type === 'flag' || c.type === 'color') return columnWidth(c);
  let max = 0;
  for (const row of rows) {
    const v = row.cells[c.id];
    if (!v) continue;
    for (const item of v.split(c.type === 'textlist' ? /[;\n]/ : '\n')) max = Math.max(max, item.trim().length);
  }
  const title = Math.min(260, columnTitle(c).length * 8.5 + 48);
  return clampWidth(Math.max(max * CHAR_W + CELL_PAD, title, 96));
}

/** Свои ширины колонок списка: id колонки → px. Хранятся в браузере (localStorage), отдельно для каждого списка. */
function readWidths(key: string): Record<string, number> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    if (!raw || typeof raw !== 'object') return {};
    return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)).map(([k, v]) => [k, clampWidth(v as number)]));
  } catch {
    return {};
  }
}

/**
 * Ширины колонок таблицы данных: по типу колонки, пока пользователь не задал свою (перетащил границу в шапке).
 * Свои ширины запоминаются в браузере для этого списка; без localStorage — живут до перезагрузки.
 */
export function useColumnWidths(listId: string) {
  const key = `ft.list.widths.${listId}`;
  const [custom, setCustom] = useState<Record<string, number>>(() => readWidths(key));
  const save = (next: Record<string, number>) => {
    setCustom(next);
    try {
      if (Object.keys(next).length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {
      /* приватный режим — ширины живут до перезагрузки */
    }
  };
  return {
    widthOf: (c: Pick<ListColumn, 'id' | 'type' | 'title'>) => custom[c.id] ?? columnWidth(c),
    /** Есть ли у списка свои ширины (тогда их можно сбросить). */
    customized: Object.keys(custom).length > 0,
    setWidth: (columnId: string, px: number) => save({ ...custom, [columnId]: clampWidth(px) }),
    reset: () => save({}),
  };
}

/**
 * Место в таблице данных — в адресе страницы, чтобы вернуться туда же из поиска: активная ячейка (row, col), первая
 * видимая строка (top) и текст поиска по таблице (find).
 */
export interface ListPlace { row?: string; col?: string; top?: string; find?: string }

export const listPlace = (s: ListPlace): ListPlace => ({ row: s.row, col: s.col, top: s.top, find: s.find });

const ROWS_CHUNK = 2000;
const CELLS_CHUNK = 20_000;

/** Черновик структуры: колонки и id тех, что были в списке, когда его правили. */
export interface ListDraft { columns: ListColumn[]; known: string[] }

/** Колонки черновика; добавленные в список уже после него (импорт, другой редактор) — в конец, иначе сохранение стёрло бы их. */
export function draftColumns(d: ListDraft, current: ListColumn[]): ListColumn[] {
  const known = new Set([...d.known, ...d.columns.map((c) => c.id)]);
  const fresh = current.filter((c) => !known.has(c.id));
  return fresh.length ? [...d.columns, ...fresh] : d.columns;
}

export const draftDirty = (d: ListDraft | null, current: ListColumn[]): boolean =>
  !!d && JSON.stringify(draftColumns(d, current)) !== JSON.stringify(current);

/**
 * Правка строк списка. Кеш списка меняется сразу, запросы уходят на сервер по одному и по порядку (иначе две
 * правки одной ячейки могли бы прийти в обратном порядке — rowQueue.ts); большие вставки режутся на части.
 * Ошибка — сообщение и перезагрузка списка с сервера.
 */
export function useListOps(id: string) {
  const utils = trpc.useUtils();
  const queue = useRowQueue(id);
  const pending = useRowsPending(id);

  const ops = useMemo(() => {
    const { patch } = queue;
    // op — одна операция пользователя, порезанная на части: после сбоя части остальные её части не отправляются.
    // Иначе вставка легла бы с дырой (позиции следующих частей рассчитаны на полный набор), а сообщение было бы одно.
    const send = (op: { failed: boolean }, call: () => Promise<{ version: number; updatedAt: string }>) => {
      void queue.run(async () => {
        if (op.failed) return;
        try {
          const stamp = await call();
          patch((l) => ({ ...l, ...stamp }));
          void utils.lists.list.invalidate();
        } catch (e) {
          op.failed = true;
          toast(errorText(e), 'error');
          queue.reload();
        }
      });
    };
    return {
      /** Новые строки с позиции at (без неё — в конец). */
      addRows(rows: ListRow[], at?: number) {
        if (!rows.length) return;
        patch((l) => {
          const fresh = rows.map((r) => applyListCells({ id: r.id, cells: {} }, Object.entries(r.cells).map(([columnId, value]) => ({ columnId, value })), l.columns));
          const next = [...l.rows];
          next.splice(at ?? next.length, 0, ...fresh);
          return { ...l, rows: next };
        });
        const op = { failed: false };
        for (let i = 0; i < rows.length; i += ROWS_CHUNK) {
          const chunk = rows.slice(i, i + ROWS_CHUNK);
          send(op, () => utils.client.lists.addRows.mutate({ id, rows: chunk, at: at === undefined ? undefined : at + i }));
        }
      },
      setCells(cells: ListCellEdit[]) {
        if (!cells.length) return;
        patch((l) => {
          const byRow = new Map<string, ListCellEdit[]>();
          for (const e of cells) byRow.set(e.rowId, [...(byRow.get(e.rowId) ?? []), e]);
          return { ...l, rows: l.rows.map((r) => (byRow.has(r.id) ? applyListCells(r, byRow.get(r.id)!, l.columns) : r)) };
        });
        const op = { failed: false };
        for (let i = 0; i < cells.length; i += CELLS_CHUNK) {
          const chunk = cells.slice(i, i + CELLS_CHUNK);
          send(op, () => utils.client.lists.setCells.mutate({ id, cells: chunk }));
        }
      },
      removeRows(rowIds: string[]) {
        if (!rowIds.length) return;
        const ids = new Set(rowIds);
        patch((l) => ({ ...l, rows: l.rows.filter((r) => !ids.has(r.id)) }));
        send({ failed: false }, () => utils.client.lists.removeRows.mutate({ id, rowIds }));
      },
    };
  }, [utils, queue, id]);

  return { ...ops, saving: pending > 0 };
}

/**
 * Операция над всеми строками (вкладка «Операции»): ждёт ещё не отправленные правки строк, затем список целиком
 * перечитывается. Ответ сервера или null, если операция не прошла (сообщение уже показано).
 */
export function useListOperation(id: string) {
  const utils = trpc.useUtils();
  const queue = useRowQueue(id);
  const [running, setRunning] = useState(false);
  const run = async <R,>(call: () => Promise<R>): Promise<R | null> => {
    setRunning(true);
    try {
      return await queue.run(call);
    } catch (e) {
      toast(errorText(e), 'error');
      return null;
    } finally {
      queue.reload();
      void utils.lists.list.invalidate();
      setRunning(false);
    }
  };
  return { running, run };
}

/** Значение ячейки для буфера обмена и выгрузки: флаг — «да» / пусто. */
export const cellText = (type: string, value: string | undefined) => (type === 'flag' ? (value ? t('да') : '') : value ?? '');

/** Строки таблицы для буфера обмена (TSV, как у Excel): ячейки с табуляцией, переводом строки или кавычкой — в кавычках. */
export function toClipboardTable(lines: string[][]): string {
  const cell = (v: string) => (/["\t\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return lines.map((line) => line.map(cell).join('\t')).join('\n');
}

/** Отказ: строк стало бы больше предела. */
/** Отказ: введённое не годится для колонки PIndex. */
export const pindexText = (): string => t('PIndex — целое число, можно со знаком, или пусто');

export const rowsLimitText = (): string => t('В списке не может быть больше {n} строк', { n: LIST_MAX_ROWS.toLocaleString(locale()) });
