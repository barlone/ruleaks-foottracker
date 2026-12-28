import { LIST_TEXTLIST, listCellFill, listFillInk, listColumnTitle, listColumnTypeLabel, textListItems, type DataList } from '@ft/shared';
import { exportFileName } from '../export/build.ts';
import { APP } from '../pdf/theme.ts';
import { breather } from '../breathe.ts';
import { writeXlsx, type XCell, type XSheet, type XStyle } from './xlsx.ts';

// Excel по списку («Списки»). Лист «Список» — таблица как на вкладке «Данные»: колонка списка = колонка листа,
// шапка закреплена, автофильтр. Значения — текст (ИНН и телефоны не превращаются в числа, формулой значение стать
// не может); флаг — «да»; заливка ячейки (ручная и у PIndex) — заливкой; цветовая метка — заливка ячейки этим цветом (в Excel по ней работает «фильтр по цвету»);
// текстовый список — элементы с новой строки в одной ячейке (импорт читает их обратно).
// Лист «О списке» — название, описание, теги, колонки с типами, когда изменён и когда сформирован файл.

const MINT = '0F7A5C';
const S = {
  head: { bold: true, color: 'FFFFFF', fill: MINT, wrap: true, valign: 'center' },
  value: { wrap: true, valign: 'top' },
  key: { bold: true, color: '555555', valign: 'top' },
  empty: { color: '808080', size: 9 },
} satisfies Record<string, XStyle>;

const cell = (v: string, s?: XStyle): XCell => ({ v, s });

/** Самая длинная строка значения. */
const longest = (text: string) => text.split('\n').reduce((n, line) => Math.max(n, line.length), 0);

export async function listXlsx(list: DataList, req: { timeZone: string }) {
  let tz = 'UTC';
  try {
    new Intl.DateTimeFormat('ru-RU', { timeZone: req.timeZone });
    tz = req.timeZone;
  } catch { /* неизвестный пояс — UTC */ }
  const fmt = new Intl.DateTimeFormat('ru-RU', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const dateTime = (iso: string) => fmt.format(new Date(iso));

  const { columns } = list;
  const titles = columns.map(listColumnTitle);
  const textOf = (type: string, v: string) => (type === LIST_TEXTLIST ? textListItems(v).join('\n') : v);
  const rows: XSheet['rows'] = [titles.map((title) => cell(title, S.head))];
  const lengths = titles.map((title) => title.length);
  // До 100 000 строк: сборка идёт с перерывами (breathe.ts), как и запись листа в xlsx.ts.
  const breathe = breather();
  for (const [n, r] of list.rows.entries()) {
    if (n % 200 === 0) await breathe();
    rows.push(columns.map((c, i) => {
      const v = r.cells[c.id] ?? '';
      // Метка — пустая ячейка с заливкой; значение в хранилище — '#rrggbb'.
      if (c.type === 'color') return v ? cell('', { fill: v.slice(1).toUpperCase() }) : null;
      const color = listCellFill(r, c);
      const fill = color ? { fill: color.slice(1).toUpperCase(), color: listFillInk(color).slice(1) } : {};
      if (!v) return color ? cell('', fill) : null;
      const text = c.type === 'flag' ? 'да' : textOf(c.type, v);
      lengths[i] = Math.max(lengths[i]!, longest(text));
      return cell(text, { ...S.value, ...fill });
    }));
  }
  const data: XSheet = {
    name: 'Список',
    // Ширина колонки — по самой длинной строке значений: от 10 до 60 символов.
    cols: columns.map((c, i) => (c.type === 'flag' || c.type === 'color' ? Math.max(10, titles[i]!.length + 4) : Math.min(60, Math.max(10, lengths[i]! + 2)))),
    rows,
    freeze: { rows: 1, cols: 0 },
    autoFilter: columns.length > 0,
  };
  if (!columns.length) data.rows = [[cell('У списка нет колонок', S.empty)]];

  const info: XSheet = {
    name: 'О списке',
    cols: [18, 90],
    rows: [
      [cell('Список', S.key), cell(list.title, S.value)],
      ...(list.descriptionMd.trim() ? [[cell('Описание', S.key), cell(list.descriptionMd.trim(), S.value)]] : []),
      ...(list.tags.length ? [[cell('Теги', S.key), cell(list.tags.map((t) => t.text).join(', '), S.value)]] : []),
      [cell('Строк', S.key), cell(String(list.rows.length), S.value)],
      [cell('Колонки', S.key), cell(columns.map((c, i) => `${titles[i]} — ${listColumnTypeLabel(c.type).toLowerCase()}`).join('\n'), S.value)],
      [cell('Изменён', S.key), cell(dateTime(list.updatedAt), S.value)],
      [cell('Сформирован', S.key), cell(`${dateTime(new Date().toISOString())} · ${APP}`, S.value)],
    ],
  };
  const bytes = await writeXlsx([data, info], { title: list.title, creator: APP });
  return { fileName: exportFileName(list.title, 'list', 'xlsx'), data: Buffer.from(bytes).toString('base64') };
}
