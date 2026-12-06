import { LIST_TEXTLIST, listColumnTitle, listColumnTypeLabel, textListItems, type DataList } from '@ft/shared';
import { exportFileName } from '../export/build.ts';
import { APP } from '../pdf/theme.ts';
import { writeXlsx, type XCell, type XSheet, type XStyle } from './xlsx.ts';

// Excel по списку («Списки»). Лист «Список» — таблица как на вкладке «Данные»: колонка списка = колонка листа,
// шапка закреплена, автофильтр. Значения — текст (ИНН и телефоны не превращаются в числа, формулой значение стать
// не может); флаг — «да»; цветовая метка — заливка ячейки этим цветом (в Excel по ней работает «фильтр по цвету»);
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

/** Ширина колонки по самой длинной строке значений: от 10 до 60 символов. */
function widthOf(texts: string[]): number {
  let max = 0;
  for (const t of texts) for (const line of t.split('\n')) max = Math.max(max, line.length);
  return Math.min(60, Math.max(10, max + 2));
}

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
  const data: XSheet = {
    name: 'Список',
    cols: columns.map((c, i) =>
      c.type === 'flag' || c.type === 'color' ? Math.max(10, titles[i]!.length + 4) : widthOf([titles[i]!, ...list.rows.map((r) => textOf(c.type, r.cells[c.id] ?? ''))]),
    ),
    rows: [
      titles.map((title) => cell(title, S.head)),
      ...list.rows.map((r) =>
        columns.map((c) => {
          const v = r.cells[c.id] ?? '';
          if (c.type === 'flag') return v ? cell('да', S.value) : null;
          // Метка — пустая ячейка с заливкой; значение в хранилище — '#rrggbb'.
          if (c.type === 'color') return v ? cell('', { fill: v.slice(1).toUpperCase() }) : null;
          return v ? cell(textOf(c.type, v), S.value) : null;
        }),
      ),
    ],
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
