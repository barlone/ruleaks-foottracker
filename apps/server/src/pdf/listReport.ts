import type { Content } from 'pdfmake/interfaces';
import { LIST_TEXTLIST, attrDisplayValue, listCellFill, listFillInk, listColumnTitle, listPdfRows, textListItems, type DataList, type ListColumn, type ListRow, type PdfRequest } from '@ft/shared';
import { breather } from '../breathe.ts';
import type { Deps } from '../ports.ts';
import { PAGE_WIDTH, rowsFit } from './fit.ts';
import { clean } from './markdown.ts';
import { Report } from './report.ts';

// PDF списка. До TABLE_COLUMNS колонок — таблица, как на вкладке «Данные» (больше четырёх — на альбомной странице);
// шире таблица на листе не читается, поэтому строка списка становится карточкой «колонка — значение».
// Строк — не больше listPdfRows: остальные отчёт не показывает и говорит об этом в шапке.

const TABLE_COLUMNS = 8;
const PORTRAIT_COLUMNS = 4;
/** Ширина строки альбомной A4 без полей. */
const LANDSCAPE_WIDTH = 760;
const NUMBER_WIDTH = 26;
const MARK_WIDTH = 44;
/** Поля между соседними колонками у lightHorizontalLines (8 + 8). */
const CELL_GAP = 16;

/** Ячейка с заливкой (ручной или по значению PIndex). */
function filledCell(c: ListColumn, row: ListRow): Content {
  const fill = listCellFill(row, c);
  const content = cellOf(c, row.cells[c.id]);
  return fill ? ({ ...(content as object), fillColor: fill, color: listFillInk(fill) } as Content) : content;
}

function cellOf(c: ListColumn, v: string | undefined): Content {
  if (!v) return { text: '' };
  if (c.type === 'flag') return { text: 'да' };
  // Метка — цветной квадрат; значение в хранилище — '#rrggbb'.
  if (c.type === 'color') return { canvas: [{ type: 'rect', x: 0, y: 1, w: 9, h: 9, r: 1.5, color: v }] };
  return { text: clean(c.type === LIST_TEXTLIST ? textListItems(v).join('\n') : attrDisplayValue(c.type, v)) };
}

export async function listPdf(deps: Deps, list: DataList, req: PdfRequest, watermark?: string) {
  const r = new Report(deps, null, req, () => false);
  r.budget.include(list.columns);
  const { columns } = list;
  const titles = columns.map((c) => clean(listColumnTitle(c)));
  const rows = list.rows.slice(0, listPdfRows(columns.length));
  const landscape = columns.length > PORTRAIT_COLUMNS && columns.length <= TABLE_COLUMNS;
  const body: Content[] = [{ text: clean(list.title), style: 'h1' }];
  if (list.tags.length) body.push({ text: r.tags(list.tags), margin: [0, 0, 0, 8] });
  if (list.descriptionMd.trim()) body.push(...r.md(list.descriptionMd));

  const breathe = breather();
  if (!columns.length || !rows.length) body.push({ text: 'Список пуст', style: 'muted' });
  else if (columns.length <= TABLE_COLUMNS) {
    const cells: Content[][] = [];
    for (const [n, row] of rows.entries()) {
      if (n % 200 === 0) await breathe();
      cells.push([{ text: String(n + 1), color: '#888' }, ...columns.map((c) => filledCell(c, row))]);
    }
    // Ширина числом, а не '*': звёздочку pdfmake растягивает под самое длинное слово (почту, ссылку), и таблица уходит
    // за край листа; в колонке заданной ширины такое слово переносится.
    const width = landscape ? LANDSCAPE_WIDTH : PAGE_WIDTH;
    const narrow = (c: ListColumn) => c.type === 'flag' || c.type === 'color';
    const marks = columns.filter(narrow).length;
    const wide = (width - NUMBER_WIDTH - marks * MARK_WIDTH - columns.length * CELL_GAP) / Math.max(1, columns.length - marks);
    const widths = [NUMBER_WIDTH, ...columns.map((c) => (narrow(c) ? MARK_WIDTH : wide))];
    body.push({
      table: {
        headerRows: 1,
        widths,
        body: [['№', ...titles].map((text) => ({ text, style: 'th' })), ...cells],
        dontBreakRows: rowsFit(cells, widths, width),
      },
      layout: 'lightHorizontalLines',
      fontSize: 8,
      margin: [0, 8, 0, 0],
    });
  } else {
    for (const [n, row] of rows.entries()) {
      if (n % 200 === 0) await breathe();
      const pairs = columns.flatMap((c, i) => (row.cells[c.id] ? [[{ text: titles[i]!, color: '#777', fontSize: 7.5 } as Content, filledCell(c, row)]] : []));
      body.push({ text: `№ ${n + 1}`, bold: true, fontSize: 8.5, margin: [0, 8, 0, 1] });
      // Пустую таблицу pdfmake не рисует (падает).
      if (pairs.length) body.push({ table: { widths: [130, '*'], body: pairs }, layout: 'ftPairs', fontSize: 8.5 });
    }
  }
  const total = list.rows.length;
  const extra: [string, Content][] = [['Строк', { text: rows.length < total ? `${total}; в отчёт вошли первые ${rows.length}` : String(total) }]];
  return r.render(list.title, 'list', body, extra, { landscape, watermark });
}
