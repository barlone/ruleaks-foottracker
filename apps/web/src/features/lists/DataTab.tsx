import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import clsx from 'clsx';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { Check, ClipboardPaste, Copy, FileSearch, Gauge, Lock, MoveHorizontal, Plus, Send, Trash2 } from 'lucide-react';
import {
  LIST_MAX_CELL, LIST_MAX_ROWS, listCellCut, listCellFill, listCellInvalid, listCellQuery, listCellTgUser, listFillInk, listFillKey, listFillable,
  LIST_PINDEX,
  LIST_TEXTLIST,
  newId,
  normalizeListCell,
  parseClipboardTable,
  parseListCell,
  textListCount,
  textListItemText,
  textListItems,
  type ListCellEdit,
  type ListRow,
} from '@ft/shared';
import { CellMenu, type CellMenuItem } from './CellMenu.tsx';
import { FillPalette } from './FillPalette.tsx';
import { ColorMark } from '../../components/ColorMark.tsx';
import { Button, Empty, Input, Spinner } from '../../components/ui.tsx';
import { copyText } from '../../lib/clipboard.ts';
import { toast } from '../../lib/toast.ts';
import { t, tn } from '../../lib/i18n.ts';
import {
  COLUMN_MAX_W, COLUMN_MIN_W, cellText, columnTitle, columnTypeLabel, fitColumnWidth, pindexText, rowsLimitText, toClipboardTable, useColumnWidths, useListOps,
  type ListData, type ListPlace,
} from './lists.ts';
import { usePindex } from './usePindex.ts';

// Вкладка «Данные»: таблица списка в духе Excel. Одна активная ячейка (стрелки, Tab, Enter), правка по двойному
// щелчку / Enter / набору текста, Delete — очистить, Ctrl+C — значение ячейки, Ctrl+V — таблица из буфера обмена
// от активной ячейки (строк не хватает — добавляются), правая кнопка мыши — меню ячейки (CellMenu.tsx). Строк могут быть тысячи: рисуются только видимые.
// Ячейка «текстового списка» многострочная — каждый элемент с новой строки, поэтому высота строки таблицы считается
// по числу элементов (сам элемент в одну строку, длинный обрезается), а окно видимых строк — по суммам высот.

const ROW_H = 34;
/** Высота строки текста в ячейке и высота строки таблицы с k элементами списка. */
const LINE_H = 20;
const rowHeight = (k: number) => Math.max(ROW_H, k * LINE_H + 14);
const HEAD_H = 46;
/** Строк текста в ячейке: элементы списка или строки многострочного текста (соединённого через перевод строки). */
const cellLines = (type: string, value: string | undefined) =>
  type === LIST_TEXTLIST ? textListCount(value) : value?.includes('\n') ? value.split('\n').length : 1;
/**
 * Ширина первой колонки (отметка строки и её номер), px: ровно под флажок и самый длинный номер — поля по 6,
 * флажок 13, зазор 6, знак номера ~6,7 (моноширинный, 11 px).
 */
const numWidth = (rowCount: number) => 12 + 13 + 6 + Math.ceil(String(Math.max(1, rowCount)).length * 6.7) + 2;
const OVERSCAN = 12;

type Cell = { row: string; col: string };

const cutText = (n: number) => tn(n, '{n} ячейка обрезана до {max} знаков.|{n} ячейки обрезаны до {max} знаков.|{n} ячеек обрезано до {max} знаков.', { max: LIST_MAX_CELL });

/** Щелчок / клавиша пришли из поля ввода (правка ячейки, свой цвет метки), а не из самой таблицы. */
const inField = (el: EventTarget) => ['INPUT', 'TEXTAREA'].includes((el as HTMLElement).tagName);

export function DataTab({ list, editable, canSearch, place, onSearch, onOpenStructure, ...props }: {
  list: ListData;
  editable: boolean;
  canSearch?: boolean;
  /** Куда вернулись из поиска; читается один раз — при открытии вкладки. */
  place: ListPlace;
  /** Поиск по ячейке — по атрибуту или в Telegram; второй аргумент — место, куда потом возвращаться. Нет — нет и пунктов меню (публичная страница). */
  onSearch?: (q: { kind: string; value: string } | { tgUser: string }, place: ListPlace) => void;
  /** Отмеченные строки — у страницы списка, чтобы пережить переключение вкладок; нет — своё состояние (публичная страница). */
  checked?: ReadonlySet<string>;
  onChecked?: (ids: ReadonlySet<string>) => void;
  /** Нет — структуру здесь не показывают (публичная страница). */
  onOpenStructure?: () => void;
}) {
  const ops = useListOps(list.id);
  const { columns, rows } = list;
  const pindex = usePindex(list.id, editable && columns.some((c) => c.type === LIST_PINDEX) && columns.some((c) => c.type === 'tgids'));
  const [query, setQuery] = useState(place.find ?? '');
  const [sel, setSel] = useState<Cell | null>(place.row && place.col ? { row: place.row, col: place.col } : null);
  const [edit, setEdit] = useState<(Cell & { value: string }) | null>(null);
  /** Правка, которую ещё не записали: по ней commit() понимает, что уже отработал (Enter, затем blur поля). */
  const editRef = useRef(edit);
  editRef.current = edit;
  /** Открытое меню ячейки и точка щелчка. */
  const [menu, setMenu] = useState<(Cell & { x: number; y: number }) | null>(null);
  const [ownChecked, setOwnChecked] = useState<ReadonlySet<string>>(new Set());
  const checked = props.checked ?? ownChecked;
  const setChecked = props.onChecked ?? setOwnChecked;
  const boxRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [boxH, setBoxH] = useState(600);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const ro = new ResizeObserver(() => setBoxH(box.clientHeight));
    ro.observe(box);
    return () => ro.disconnect();
  }, [columns.length > 0]);

  /** Строки, проходящие фильтр, со своими номерами в списке. */
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = rows.map((row, i) => ({ row, n: i + 1 }));
    if (!q) return all;
    const textCols = columns.filter((c) => c.type !== 'flag' && c.type !== 'color').map((c) => c.id);
    return all.filter(({ row }) => textCols.some((id) => row.cells[id]?.toLowerCase().includes(q)));
  }, [rows, columns, query]);
  const indexOf = useMemo(() => new Map(visible.map((v, i) => [v.row.id, i])), [visible]);

  /** Верхние края строк (и низ последней), когда в списке есть многострочные ячейки; без них все строки одной высоты. */
  const tops = useMemo(() => {
    const textCols = columns.filter((c) => c.type !== 'flag' && c.type !== 'color');
    let tall = false;
    const out = new Float64Array(visible.length + 1);
    visible.forEach(({ row }, i) => {
      let k = 1;
      for (const c of textCols) k = Math.max(k, cellLines(c.type, row.cells[c.id]));
      if (k > 1) tall = true;
      out[i + 1] = out[i]! + rowHeight(k);
    });
    return tall ? out : null;
  }, [visible, columns]);
  const topOf = (i: number) => (tops ? tops[i]! : i * ROW_H);
  /** Строка, в которую попадает отступ y от начала таблицы (за концом — число строк). */
  const rowAt = (y: number) => {
    if (!tops) return Math.max(0, Math.min(visible.length, Math.floor(y / ROW_H)));
    let lo = 0;
    let hi = visible.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (tops[mid]! <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  // Ширины — по типу колонки или свои (граница в шапке перетаскивается; двойной щелчок — по содержимому).
  const colWidths = useColumnWidths(list.id);
  /** Перетаскиваемая сейчас граница: ширина меняется на лету, запоминается при отпускании. */
  const [drag, setDrag] = useState<{ col: string; from: number; x: number; width: number } | null>(null);
  const widths = columns.map((c) => (drag?.col === c.id ? drag.width : colWidths.widthOf(c)));
  const numW = numWidth(rows.length);
  const total = numW + widths.reduce((a, b) => a + b, 0);

  // Активная ячейка всегда на виду (шапка и колонка номеров закреплены и её не закрывают).
  const selRow = sel ? indexOf.get(sel.row) : undefined;
  const selCol = sel ? columns.findIndex((c) => c.id === sel.col) : -1;
  // Возврат из поиска: первой видимой снова становится та же строка (до showSel: если ячейка всё равно не видна, он докрутит).
  useLayoutEffect(() => {
    const box = boxRef.current;
    const first = place.top === undefined ? undefined : indexOf.get(place.top);
    if (!box || (!place.top && !place.row)) return;
    if (first !== undefined) box.scrollTop = topOf(first);
    setScrollTop(box.scrollTop);
    box.focus({ preventScroll: true });
  }, []);
  const showSel = () => {
    const box = boxRef.current;
    if (!box || selRow === undefined || selCol < 0) return;
    const top = topOf(selRow);
    // Строка выше экрана (длинный список в ячейке) показывается с начала.
    const bodyH = box.clientHeight - HEAD_H;
    const h = Math.min(topOf(selRow + 1) - top, bodyH);
    if (top < box.scrollTop) box.scrollTop = top;
    else if (top + h > box.scrollTop + bodyH) box.scrollTop = top + h - bodyH;
    const left = widths.slice(0, selCol).reduce((a, b) => a + b, 0);
    const bodyW = box.clientWidth - numW;
    if (left < box.scrollLeft) box.scrollLeft = left;
    else if (left + widths[selCol]! > box.scrollLeft + bodyW) box.scrollLeft = left + widths[selCol]! - bodyW;
  };
  // Только при смене активной ячейки и начале правки: прокрутка колесом её не возвращает.
  useEffect(showSel, [selRow, selCol, !!edit]);

  const focusBox = () => boxRef.current?.focus({ preventScroll: true });
  const valueOf = (c: Cell) => rows.find((r) => r.id === c.row)?.cells[c.col] ?? '';
  const typeOf = (colId: string) => columns.find((c) => c.id === colId)?.type ?? 'text';
  const isLocked = (colId: string) => !!columns.find((c) => c.id === colId)?.locked;
  const lockedText = () => toast(t('Колонка неизменяемая: её значения нельзя менять'), 'error');
  const isMark = (colId: string) => typeOf(colId) === 'flag' || typeOf(colId) === 'color';

  const commit = () => {
    const e = editRef.current;
    if (!e) return;
    editRef.current = null;
    setEdit(null);
    // Неподходящее для PIndex не стирает прежнее значение.
    if (listCellInvalid(typeOf(e.col), e.value)) return toast(pindexText(), 'error');
    // На сервер — уже приведённое значение: длиннее предела он отказал бы, и пропала бы вся правка.
    const value = normalizeListCell(typeOf(e.col), e.value);
    if (value !== valueOf(e)) ops.setCells([{ rowId: e.row, columnId: e.col, value }]);
    if (listCellCut(typeOf(e.col), e.value)) toast(cutText(1), 'error');
  };
  const cancel = () => {
    editRef.current = null;
    setEdit(null);
  };
  const startEdit = (c: Cell, initial?: string) => {
    if (!editable || isMark(c.col)) return;
    if (isLocked(c.col)) return lockedText();
    setSel(c);
    // Список правится по элементу на строку.
    const list = typeOf(c.col) === LIST_TEXTLIST;
    setEdit({ ...c, value: list ? textListItemText(initial ?? textListItems(valueOf(c)).join('\n')) : initial ?? valueOf(c) });
  };
  const toggleFlag = (c: Cell) => {
    if (!editable) return;
    if (isLocked(c.col)) return lockedText();
    ops.setCells([{ rowId: c.row, columnId: c.col, value: valueOf(c) ? '' : '1' }]);
  };

  const move = (dr: number, dc: number) => {
    if (selRow === undefined || selCol < 0) return;
    const r = Math.max(0, Math.min(visible.length - 1, selRow + dr));
    const c = Math.max(0, Math.min(columns.length - 1, selCol + dc));
    setSel({ row: visible[r]!.row.id, col: columns[c]!.id });
  };

  /** Пустая строка в конец списка; активной становится её ячейка в колонке col (или в первой). */
  const addRow = (col?: string) => {
    if (rows.length >= LIST_MAX_ROWS) return toast(rowsLimitText(), 'error');
    const row: ListRow = { id: newId(), cells: {} };
    // Под фильтр пустая строка не попадёт — он сбрасывается.
    setQuery('');
    ops.addRows([row]);
    setSel({ row: row.id, col: col ?? columns[0]!.id });
    focusBox();
  };

  /** Таблица из буфера: от ячейки at по видимым строкам, не хватило строк (или ячейка не выбрана) — новые в конец. */
  const pasteTable = (text: string, at: Cell | null) => {
    const table = parseClipboardTable(text);
    if (!table.length) return;
    const r0 = at ? indexOf.get(at.row) : undefined;
    const c0 = at ? Math.max(0, columns.findIndex((c) => c.id === at.col)) : 0;
    const edits: ListCellEdit[] = [];
    const fresh: ListRow[] = [];
    let cut = false;
    /** Значения попали на неизменяемые колонки — пропускаются. */
    let locked = false;
    /** Не годится для колонки PIndex — тоже пропускается. */
    let invalid = false;
    let long = 0;
    const width = Math.max(...table.map((line) => line.length));
    if (columns.slice(c0, c0 + width).every((c) => c.locked)) return lockedText();
    table.forEach((line, i) => {
      const target = r0 === undefined ? undefined : visible[r0 + i]?.row;
      const cells: Record<string, string> = {};
      line.forEach((cell, j) => {
        const col = columns[c0 + j];
        if (col?.locked) {
          if (cell.trim()) locked = true;
        } else if (col && listCellInvalid(col.type, cell)) {
          invalid = true;
        } else if (col) {
          cells[col.id] = parseListCell(col.type, cell);
          if (listCellCut(col.type, cell)) long++;
        }
        else if (cell.trim()) cut = true;
      });
      if (target) for (const [columnId, value] of Object.entries(cells)) edits.push({ rowId: target.id, columnId, value });
      else fresh.push({ id: newId(), cells: Object.fromEntries(Object.entries(cells).filter(([, v]) => v)) });
    });
    if (rows.length + fresh.length > LIST_MAX_ROWS) return toast(rowsLimitText(), 'error');
    ops.setCells(edits);
    ops.addRows(fresh);
    // Новые строки встают в конец списка; при включённом поиске по таблице их может быть не видно.
    const hidden = fresh.length && query.trim() ? ` ${tn(fresh.length, '{n} новая строка — в конце списка, поиск по таблице может её скрывать.|{n} новые строки — в конце списка, поиск по таблице может их скрывать.|{n} новых строк — в конце списка, поиск по таблице может их скрывать.')}` : '';
    const note = (locked ? ` ${t('Значения неизменяемых колонок пропущены.')}` : '') + (invalid ? ` ${t('Не подходящие для PIndex значения пропущены.')}` : '') + (cut ? ` ${t('Значения правее последней колонки отброшены.')}` : '')
      + (long ? ` ${cutText(long)}` : '') + hidden;
    toast(tn(table.length, 'Вставлена {n} строка|Вставлены {n} строки|Вставлено {n} строк') + note);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Только когда фокус на самой таблице: поле правки и палитра цвета разбирают клавиши сами.
    if (e.target !== e.currentTarget || !sel || selRow === undefined) return;
    const page = Math.max(1, Math.floor((boxH - HEAD_H) / ROW_H) - 1);
    const nav: Record<string, () => void> = {
      ArrowUp: () => move(-1, 0),
      ArrowDown: () => move(1, 0),
      ArrowLeft: () => move(0, -1),
      ArrowRight: () => move(0, 1),
      PageUp: () => move(-page, 0),
      PageDown: () => move(page, 0),
      Home: () => (e.ctrlKey ? move(-visible.length, -columns.length) : move(0, -columns.length)),
      End: () => (e.ctrlKey ? move(visible.length, columns.length) : move(0, columns.length)),
    };
    if (e.key === 'Tab') {
      // С крайней колонки Tab уходит из таблицы дальше по странице — как обычно.
      if (e.shiftKey ? selCol === 0 : selCol === columns.length - 1) return;
      e.preventDefault();
      return move(0, e.shiftKey ? -1 : 1);
    }
    if (nav[e.key]) {
      e.preventDefault();
      return nav[e.key]!();
    }
    if (!editable || e.ctrlKey || e.metaKey || e.altKey) return;
    const flag = typeOf(sel.col) === 'flag';
    if (e.key === 'Enter' || e.key === 'F2' || (e.key === ' ' && flag)) {
      e.preventDefault();
      if (flag) toggleFlag(sel);
      else startEdit(sel);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      if (valueOf(sel) && isLocked(sel.col)) lockedText();
      else if (valueOf(sel)) ops.setCells([{ rowId: sel.row, columnId: sel.col, value: '' }]);
    } else if (e.key.length === 1 && !isMark(sel.col)) {
      // Набор текста сразу начинает правку — набранный знак заменяет прежнее значение.
      e.preventDefault();
      startEdit(sel, e.key);
    }
  };

  const onEditKey = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    e.stopPropagation();
    // В списке Shift+Enter — следующий элемент (новая строка поля).
    if (e.key === 'Enter' && e.shiftKey && e.currentTarget.tagName === 'TEXTAREA') return;
    if (e.key === 'Escape') {
      cancel();
      focusBox();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const last = selRow === visible.length - 1;
      commit();
      focusBox();
      if (e.key === 'Tab') move(0, e.shiftKey ? -1 : 1);
      // Enter в последней строке продолжает список: ввод подряд, строка за строкой.
      else if (last && !query.trim()) addRow(sel?.col);
      else move(1, 0);
    }
  };

  const onCopy = (e: ClipboardEvent<HTMLDivElement>) => {
    if (inField(e.target) || !sel) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', cellText(typeOf(sel.col), valueOf(sel)));
  };
  const copyCell = async (c: Cell) => {
    if (await copyText(cellText(typeOf(c.col), valueOf(c)))) toast(t('Скопировано'));
    else toast(t('Не удалось скопировать'), 'error');
  };
  /** Telegram ID → PIndex: по пункту на каждую колонку PIndex списка (обычно она одна). */
  const pindexItems = (c: Cell, tgid: string): CellMenuItem[] => {
    const { state } = pindex;
    if (!state || typeOf(c.col) !== 'tgids') return [];
    const targets = columns.filter((x) => x.type === LIST_PINDEX);
    return targets.map((to) => {
      const why = to.locked ? t('колонка неизменяемая') : state.busy ? t('идёт расчёт') : !state.available ? t('нет воркера') : undefined;
      return {
        label: targets.length > 1 ? t('Рассчитать PIndex → «{title}»', { title: columnTitle(to) }) : t('Рассчитать PIndex'),
        icon: Gauge,
        hint: tgid ? why : undefined,
        disabled: !tgid || !!why,
        onSelect: () => void pindex.start({ rowId: c.row, tgColumnId: c.col, columnId: to.id }),
      };
    });
  };
  const menuItems = (c: Cell): CellMenuItem[] => {
    const row = rows.find((r) => r.id === c.row);
    const column = columns.find((x) => x.id === c.col);
    const q = row && column ? listCellQuery(row, column) : null;
    const tgUser = row && column ? listCellTgUser(row, column) : null;
    const placeOf = (): ListPlace => ({ row: c.row, col: c.col, top: visible[rowAt(boxRef.current?.scrollTop ?? 0)]?.row.id, find: query.trim() || undefined });
    return [
      { label: t('Скопировать'), icon: Copy, hint: 'Ctrl+C', disabled: !valueOf(c), onSelect: () => void copyCell(c) },
      ...(q && onSearch
        ? [{
            label: t('Поиск по атрибуту'),
            icon: FileSearch,
            disabled: !canSearch || !q.value,
            onSelect: () => onSearch(q, placeOf()),
          }]
        : []),
      ...(tgUser !== null && onSearch
        ? [{ label: t('Поиск в Telegram'), icon: Send, disabled: !canSearch || !tgUser, onSelect: () => onSearch({ tgUser }, placeOf()) }]
        : []),
      ...pindexItems(c, q?.value ?? ''),
    ];
  };
  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (inField(e.target) || !editable) return;
    e.preventDefault();
    pasteTable(e.clipboardData.getData('text/plain'), sel);
  };

  // Не на каждую перерисовку: при прокрутке списка в сто тысяч строк таблица рисуется заново десятки раз в секунду.
  const marked = useMemo(() => (checked.size ? visible.filter((v) => checked.has(v.row.id)) : []), [visible, checked]);
  const allMarked = visible.length > 0 && marked.length === visible.length;
  const toggleRow = (id: string) => {
    const next = new Set(checked);
    if (!next.delete(id)) next.add(id);
    setChecked(next);
  };

  const copyRows = async () => {
    const lines = (marked.length ? marked : visible).map(({ row }) => columns.map((c) => cellText(c.type, row.cells[c.id])));
    if (await copyText(toClipboardTable(lines))) toast(tn(lines.length, 'Скопирована {n} строка|Скопированы {n} строки|Скопировано {n} строк'));
  };
  const pasteRows = async () => {
    try {
      pasteTable(await navigator.clipboard.readText(), null);
    } catch {
      toast(t('Браузер не дал прочитать буфер обмена — щёлкните по таблице и нажмите Ctrl+V'), 'error');
    }
  };

  // Строк стало меньше (поиск, удаление), а прокрутка осталась ниже их конца: окно считается от последнего экрана,
  // иначе таблица пуста, а распорка над ней не даёт браузеру самому вернуть прокрутку.
  const bodyH = topOf(visible.length);
  const top = Math.min(scrollTop, Math.max(0, bodyH + HEAD_H - boxH));
  const start = Math.max(0, rowAt(top) - OVERSCAN);
  const end = Math.min(visible.length, rowAt(top + boxH) + 1 + OVERSCAN);

  // Строка с правкой ушла из показанного окна (прокрутка, поиск по таблице) — её поле ввода исчезает без события blur:
  // набранное записывается сразу. То же при уходе со страницы.
  const editRow = edit ? indexOf.get(edit.row) : undefined;
  const editGone = !!edit && (editRow === undefined || editRow < start || editRow >= end);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  /** Поле уже было на экране: правка, начатая в прокрученной за край ячейке, сначала прокручивает таблицу к ней. */
  const editShown = useRef(false);
  useEffect(() => {
    if (!editGone) editShown.current = !!edit;
    else if (editShown.current) {
      commitRef.current();
      // Вместе с полем пропал и фокус — клавиши дальше разбирает таблица.
      if (document.activeElement === document.body) boxRef.current?.focus({ preventScroll: true });
    }
  }, [editGone, !!edit]);
  useEffect(() => () => commitRef.current(), []);

  if (!columns.length) {
    return (
      <div className="py-5 pl-6 pr-[30px]">
        <Empty>
          <div>{t('У списка ещё нет колонок.')}</div>
          {onOpenStructure && <Button className="mt-4" onClick={onOpenStructure}>{t('Задать структуру')}</Button>}
        </Empty>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3 pb-4 pl-6 pr-[30px] pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('Найти в списке…')} className="h-9! max-w-xs" />
        <span className="font-mono text-xs text-mute">
          {query.trim() ? t('{n} из {total}', { n: visible.length, total: rows.length }) : tn(rows.length, '{n} строка|{n} строки|{n} строк')}
        </span>
        {ops.saving && <Spinner />}
        {(pindex.starting || pindex.job) && (
          <span className="flex items-center gap-2 font-mono text-xs text-dim">
            <Spinner />
            {!pindex.job
              ? t('PIndex: запрос комментариев…')
              : pindex.job.state === 'queued'
                ? t('PIndex для ID {tgid}: ждёт воркера', { tgid: pindex.job.tgid })
                : t('PIndex для ID {tgid}: {done} из {total}', { tgid: pindex.job.tgid, done: pindex.job.done, total: pindex.job.total })}
            {pindex.job && (pindex.cancelling
              ? <span className="text-mute">{t('отменяется…')}</span>
              : <Button size="sm" variant="ghost" onClick={() => pindex.cancel(pindex.job!.id)}>{t('Отмена')}</Button>)}
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {editable && marked.length > 0 && (
            <ConfirmButton
              label={tn(marked.length, 'Удалить {n} строку|Удалить {n} строки|Удалить {n} строк')}
              onConfirm={() => {
                ops.removeRows(marked.map((v) => v.row.id));
                setChecked(new Set());
                setSel(null);
              }}
            />
          )}
          {colWidths.customized && (
            <Button size="sm" variant="ghost" onClick={colWidths.reset} title={t('Вернуть колонкам ширину по их типу')}>
              <MoveHorizontal size={14} /> {t('Сбросить ширины')}
            </Button>
          )}
          <Button size="sm" onClick={() => void copyRows()} disabled={!visible.length} title={t('Скопировать строки в буфер обмена — отмеченные или все показанные — таблицей, как в Excel')}>
            <Copy size={14} /> {marked.length ? t('Копировать отмеченные') : t('Копировать все')}
          </Button>
          {editable && (
            <>
              <Button size="sm" onClick={() => void pasteRows()} title={t('Добавить в конец списка строки из буфера обмена: колонка или таблица из Excel. Ctrl+V в таблице вставляет от выбранной ячейки')}>
                <ClipboardPaste size={14} /> {t('Вставить строки')}
              </Button>
              <Button size="sm" variant="primary" onClick={() => addRow()}><Plus size={14} /> {t('Строка')}</Button>
            </>
          )}
        </div>
      </div>

      <div
        ref={boxRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onCopy={onCopy}
        onPaste={onPaste}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="min-h-0 flex-1 overflow-auto rounded-xl border border-line bg-panel outline-none focus:border-mint/50"
      >
        <table className="table-fixed border-separate border-spacing-0 select-none text-sm" style={{ width: total }}>
          <colgroup>
            <col style={{ width: numW }} />
            {columns.map((c, i) => <col key={c.id} style={{ width: widths[i] }} />)}
          </colgroup>
          <thead>
            <tr style={{ height: HEAD_H }}>
              <th className="sticky left-0 top-0 z-30 border-b border-r border-line bg-panel px-1.5 text-left">
                <label className="flex cursor-pointer items-center gap-1.5 font-mono text-[11px] font-normal text-mute">
                  <input
                    type="checkbox"
                    checked={allMarked}
                    onChange={() => setChecked(allMarked ? new Set() : new Set(visible.map((v) => v.row.id)))}
                    title={t('Отметить все строки')}
                    className="accent-[var(--color-mint)]"
                  />
                  №
                </label>
              </th>
              {columns.map((c) => (
                <th key={c.id} className="group/col sticky top-0 z-20 border-b border-r border-line bg-panel px-2.5 text-left font-normal">
                  <span className="flex items-center gap-1.5 font-semibold" title={columnTitle(c)}>
                    <AttrGlyph field={c.type} size={13} className="text-mint/70" />
                    <span className="truncate">{columnTitle(c)}</span>
                    {c.locked && <span title={t('Неизменяемая')} className="shrink-0 text-warn"><Lock size={11} /></span>}
                  </span>
                  {/* Тип — второй строкой, когда у колонки своё название. */}
                  {c.title && <span className="block truncate font-mono text-[10px] uppercase tracking-wider text-mute">{columnTypeLabel(c.type)}</span>}
                  {/* Граница колонки: тянуть — своя ширина (запоминается), двойной щелчок — по содержимому. */}
                  <span
                    role="separator"
                    aria-orientation="vertical"
                    title={t('Потяните, чтобы изменить ширину колонки; двойной щелчок — по содержимому')}
                    onPointerDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      e.currentTarget.setPointerCapture(e.pointerId);
                      const from = colWidths.widthOf(c);
                      setDrag({ col: c.id, from, x: e.clientX, width: from });
                    }}
                    onPointerMove={(e) => {
                      if (drag?.col === c.id) setDrag({ ...drag, width: Math.min(COLUMN_MAX_W, Math.max(COLUMN_MIN_W, drag.from + e.clientX - drag.x)) });
                    }}
                    onPointerUp={() => {
                      if (drag?.col !== c.id) return;
                      if (drag.width !== drag.from) colWidths.setWidth(c.id, drag.width);
                      setDrag(null);
                    }}
                    onPointerCancel={() => setDrag(null)}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      colWidths.setWidth(c.id, fitColumnWidth(c, rows));
                    }}
                    className={clsx(
                      'absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize touch-none',
                      'after:absolute after:inset-y-1.5 after:left-1/2 after:w-px after:-translate-x-1/2 after:transition',
                      drag?.col === c.id ? 'after:bg-mint' : 'after:bg-transparent group-hover/col:after:bg-mint/50 hover:after:bg-mint',
                    )}
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {start > 0 && <tr style={{ height: topOf(start) }}><td colSpan={columns.length + 1} /></tr>}
            {visible.slice(start, end).map(({ row, n }, i) => (
              <tr key={row.id} className={clsx('group', checked.has(row.id) && 'bg-mint/5')} style={{ height: topOf(start + i + 1) - topOf(start + i) }}>
                <td className="sticky left-0 z-10 border-b border-r border-line-soft bg-panel px-1.5">
                  <label className="flex cursor-pointer items-center gap-1.5 font-mono text-[11px] text-mute">
                    <input type="checkbox" checked={checked.has(row.id)} onChange={() => toggleRow(row.id)} className="accent-[var(--color-mint)]" />
                    {n}
                  </label>
                </td>
                {columns.map((c) => {
                  const cell = { row: row.id, col: c.id };
                  const value = row.cells[c.id] ?? '';
                  const active = sel?.row === row.id && sel.col === c.id;
                  const fill = listCellFill(row, c);
                  const text = c.type !== 'flag' && c.type !== 'color';
                  return (
                    <td
                      key={c.id}
                      onMouseDown={() => !active && (commit(), setSel(cell))}
                      // Фокус — на таблицу (клавиши), кроме щелчка в поле правки и в выбор своего цвета.
                      onClick={(e) => !inField(e.target) && focusBox()}
                      // В поле правки — меню браузера: там копируют и вставляют выделенный текст.
                      onContextMenu={(e) => {
                        if (inField(e.target)) return;
                        e.preventDefault();
                        setMenu({ ...cell, x: e.clientX, y: e.clientY });
                        if (c.type === 'tgids') pindex.refresh();
                      }}
                      // Двойной щелчок в самом поле правки выделяет слово, а не начинает правку заново.
                      onDoubleClick={(e) => !inField(e.target) && startEdit(cell)}
                      style={fill ? { background: fill, color: listFillInk(fill) } : undefined}
                      className={clsx(
                        'relative border-b border-r border-line-soft px-2.5',
                        active && 'outline outline-2 -outline-offset-2 outline-mint',
                        editable && !c.locked && c.type !== 'color' && 'cursor-cell',
                        // Рядом с многострочными ячейками текст читается от верха строки.
                        tops && text && 'py-1.5 align-top',
                      )}
                    >
                      {c.type === 'flag' ? (
                        <span
                          role="checkbox"
                          aria-checked={!!value}
                          onClick={() => toggleFlag(cell)}
                          className={clsx(
                            'mx-auto grid size-4 place-items-center rounded-sm border transition',
                            value ? 'border-mint bg-mint text-mint-ink' : fill ? 'border-current' : 'border-text/30',
                            editable && !c.locked && 'cursor-pointer hover:border-mint',
                          )}
                        >
                          {value && <Check size={12} strokeWidth={3} />}
                        </span>
                      ) : c.type === 'color' ? (
                        <ColorMark
                          value={value || undefined}
                          editable={editable && !c.locked}
                          onChange={(color) => ops.setCells([{ rowId: row.id, columnId: c.id, value: color ?? '' }])}
                          className="justify-center"
                        />
                      ) : active && edit && (c.type === LIST_TEXTLIST || value.includes('\n')) ? (
                        <div className="absolute inset-x-0 top-0 z-10 bg-bg shadow-lg outline-2 -outline-offset-2 outline-mint">
                          <textarea
                            autoFocus
                            rows={edit.value.split('\n').length + 1}
                            value={edit.value}
                            onFocus={(e) => e.target.setSelectionRange(e.target.value.length, e.target.value.length)}
                            onChange={(e) => setEdit({ ...edit, value: c.type === LIST_TEXTLIST ? textListItemText(e.target.value) : e.target.value })}
                            onPaste={(e) => {
                              // В буфере список обычно через «;» — в поле каждый элемент встаёт на свою строку.
                              const pasted = e.clipboardData.getData('text/plain');
                              if (c.type !== LIST_TEXTLIST || !pasted.includes(';')) return;
                              e.preventDefault();
                              const el = e.currentTarget;
                              const value = el.value.slice(0, el.selectionStart) + pasted.replace(/\s*;\s*/g, '\n') + el.value.slice(el.selectionEnd);
                              setEdit({ ...edit, value });
                            }}
                            onKeyDown={onEditKey}
                            onBlur={commit}
                            className="block w-full resize-none select-text bg-transparent px-2.5 py-1.5 font-mono text-sm leading-5 text-text outline-none"
                          />
                          <div className="px-2.5 pb-1 text-[10px] text-mute">{c.type === LIST_TEXTLIST ? t('Каждое значение — с новой строки (Shift+Enter)') : t('Новая строка — Shift+Enter')}</div>
                        </div>
                      ) : active && edit ? (
                        <input
                          autoFocus
                          value={edit.value}
                          onChange={(e) => setEdit({ ...edit, value: e.target.value })}
                          onKeyDown={onEditKey}
                          onBlur={commit}
                          className="absolute inset-0 w-full select-text bg-bg px-2.5 font-mono text-sm text-text outline-2 -outline-offset-2 outline-mint"
                        />
                      ) : c.type === LIST_TEXTLIST ? (
                        textListItems(value).map((item) => (
                          <span key={item} className="block truncate font-mono leading-5" title={item}>{item}</span>
                        ))
                      ) : value.includes('\n') ? (
                        value.split('\n').map((line, i) => <span key={i} className="block h-5 truncate font-mono leading-5" title={line}>{line}</span>)
                      ) : (
                        <span className="block truncate font-mono leading-5" title={value || undefined}>{value}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
            {end < visible.length && <tr style={{ height: bodyH - topOf(end) }}><td colSpan={columns.length + 1} /></tr>}
          </tbody>
        </table>
        {visible.length === 0 && (
          <div className="sticky left-0 p-8 text-center font-mono text-sm text-mute">
            {rows.length
              ? t('Ничего не найдено')
              : editable
                ? t('Список пуст. Добавьте строку или вставьте данные из буфера обмена (Ctrl+V) — например, колонку из Excel.')
                : t('Список пуст')}
          </div>
        )}
      </div>
      {menu && (
        <CellMenu
          key={`${menu.x}:${menu.y}`}
          x={menu.x}
          y={menu.y}
          items={menuItems(menu)}
          extra={editable && listFillable(typeOf(menu.col)) && (
            <FillPalette
              value={rows.find((r) => r.id === menu.row)?.cells[listFillKey(menu.col)]}
              onPick={(color) => ops.setCells([{ rowId: menu.row, columnId: listFillKey(menu.col), value: color ?? '' }])}
              onClose={() => setMenu(null)}
            />
          )}
          onClose={() => setMenu(null)}
          onReturnFocus={focusBox}
        />
      )}
    </div>
  );
}

/** Опасное действие в два нажатия: второе — в течение 3 с, иначе кнопка возвращается к обычному виду. */
function ConfirmButton({ label, onConfirm }: { label: string; onConfirm: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <Button
      size="sm"
      variant="danger"
      className={clsx(armed && 'bg-danger/15')}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onConfirm();
      }}
    >
      <Trash2 size={14} /> {armed ? t('Нажмите ещё раз, чтобы удалить') : label}
    </Button>
  );
}
