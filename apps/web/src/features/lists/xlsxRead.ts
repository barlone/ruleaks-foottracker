// Чтение книги Excel (.xlsx) в браузере — для импорта в список. Файл никуда не уходит: ZIP разбирается здесь же
// (распаковка — DecompressionStream браузера), XML — DOMParser. Берётся только то, что нужно списку: текст ячеек
// (общие и встроенные строки, числа, даты по формату ячейки, логические) и цвет сплошной заливки — им экспорт
// списка записывает цветовую метку. Формулы читаются своим последним вычисленным значением.
// Листы и общие строки распаковываются и разбираются порциями с перерывами (elements): 30 МБ файла могут
// распаковаться в сотни мегабайт XML, и разбор одним куском повесил бы вкладку.

/** Лист книги: строки значений (выровнены по ширине) и заливки ячеек. */
export interface XlsxSheet {
  name: string;
  /** Ширина — по самой правой колонке, где есть текст. */
  width: number;
  rows: string[][];
  /** Цвет заливки ячейки '#rrggbb' по ключу «строка:колонка» (индексы в rows). */
  fills: Map<string, string>;
  /** Лист обрезан: строк или колонок в нём больше, чем читается. */
  truncated: boolean;
}

/** Файл не читается как книга .xlsx (старый .xls, CSV, повреждён). */
export class BadXlsx extends Error {}

const MAX_ROWS = 100_000;
const MAX_COLS = 200;
/** Больше ячеек с одного листа не берётся: столько вмещает список (LIST_MAX_ROWS × LIST_MAX_COLUMNS). */
const MAX_CELLS = 5_000_000;
/** Просматривается строк всех листов вместе, считая пустые (у Excel на листе не больше 1 048 576), и общих строк текста. */
const MAX_SCAN = 2_000_000;
/** Распакованная книга (все её части вместе) больше не читается — защита от «zip-бомбы». */
const MAX_BOOK = 300 * 1024 * 1024;
/** Части, которые разбираются целиком: оглавление книги и стили. */
const MAX_WHOLE = 20 * 1024 * 1024;
/** Порция XML на один разбор и предел одного элемента (строки листа). */
const BATCH = 1024 * 1024;
const MAX_ELEMENT = 16 * BATCH;

// ---------- ZIP ----------

type Part = { method: number; offset: number; size: number; rawSize: number };

function zipParts(buf: ArrayBuffer): Map<string, Part> {
  const v = new DataView(buf);
  // Конец центрального каталога — в хвосте файла (после него только комментарий, до 64 КБ).
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 22 - 0xffff); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new BadXlsx();
  const count = v.getUint16(eocd + 10, true);
  let at = v.getUint32(eocd + 16, true);
  const parts = new Map<string, Part>();
  const utf8 = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (at + 46 > buf.byteLength || v.getUint32(at, true) !== 0x02014b50) throw new BadXlsx();
    const nameLen = v.getUint16(at + 28, true);
    if (at + 46 + nameLen > buf.byteLength) throw new BadXlsx();
    const name = utf8.decode(new Uint8Array(buf, at + 46, nameLen));
    parts.set(name, { method: v.getUint16(at + 10, true), size: v.getUint32(at + 20, true), rawSize: v.getUint32(at + 24, true), offset: v.getUint32(at + 42, true) });
    at += 46 + nameLen + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
  }
  return parts;
}

/** Чтение одной книги: сколько ещё можно распаковать байт и просмотреть строк, не закрыто ли окно. */
interface Reading { left: number; rows: number; signal?: AbortSignal }

/** Часть книги текстом, по мере распаковки. */
async function* partChunks(buf: ArrayBuffer, p: Part, book: Reading): AsyncGenerator<string> {
  const v = new DataView(buf);
  // 0xffffffff — ZIP64: книги такого размера не читаем.
  if (p.size === 0xffffffff || p.rawSize > book.left || p.offset + 30 > buf.byteLength || v.getUint32(p.offset, true) !== 0x04034b50) throw new BadXlsx();
  const start = p.offset + 30 + v.getUint16(p.offset + 26, true) + v.getUint16(p.offset + 28, true);
  if (start + p.size > buf.byteLength) throw new BadXlsx();
  const bytes = new Uint8Array(buf, start, p.size);
  if (p.method !== 0 && p.method !== 8) throw new BadXlsx();
  // Заявленному в каталоге размеру (rawSize) верить нельзя: распаковка считается по ходу и обрывается на пределе.
  // Битый поток (ошибка распаковки) — тоже «файл не читается».
  const packed = new Blob([bytes]).stream();
  const reader = (p.method === 0 ? packed : packed.pipeThrough(new DecompressionStream('deflate-raw'))).getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw new BadXlsx(); });
      book.signal?.throwIfAborted();
      if (done) break;
      book.left -= value.length;
      if (book.left < 0) throw new BadXlsx();
      yield decoder.decode(value, { stream: true });
    }
    yield decoder.decode();
  } finally {
    // И при ошибке, и когда читатель взял достаточно строк и ушёл.
    void reader.cancel().catch(() => {});
  }
}

/** Небольшая часть книги целиком. */
async function partText(buf: ArrayBuffer, p: Part, book: Reading): Promise<string> {
  let out = '';
  for await (const chunk of partChunks(buf, p, book)) {
    out += chunk;
    if (out.length > MAX_WHOLE) throw new BadXlsx();
  }
  return out;
}

// ---------- XML ----------

function xml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new BadXlsx();
  return doc;
}

/** Элементы по локальному имени: у части программ теги книги с префиксом пространства имён. */
const all = (node: Document | Element, name: string) => [...node.getElementsByTagNameNS('*', name)];
const kids = (node: Element, name: string) => [...node.children].filter((c) => c.localName === name);

/**
 * Повторяющиеся элементы большой части книги (<row> листа, <si> общих строк) порциями: из текста вырезается кусок по
 * последний закрытый элемент и разбирается внутри того же корневого тега (в нём объявлены пространства имён).
 * Между порциями вкладка успевает ответить пользователю.
 */
async function* elements(chunks: AsyncGenerator<string>, root: 'worksheet' | 'sst', item: 'row' | 'si'): AsyncGenerator<Element[]> {
  let open = '';
  let prefix = '';
  let rest = '';
  /** С какой длины остатка искать конец элемента: не нашёлся — вдвое дальше, а не после каждого куска. */
  let need = BATCH;
  const take = (end: number): Element[] => {
    const part = rest.slice(0, end);
    rest = rest.slice(end);
    const from = part.search(new RegExp(`<${prefix}${item}[\\s/>]`));
    return from < 0 ? [] : all(xml(`${open}${part.slice(from)}</${prefix}${root}>`), item);
  };
  const lastEnd = () => {
    const tag = `</${prefix}${item}>`;
    const at = rest.lastIndexOf(tag);
    return at < 0 ? 0 : at + tag.length;
  };
  for await (const chunk of chunks) {
    rest += chunk;
    if (!open) {
      const m = new RegExp(`<((?:[\\w.-]+:)?)${root}(?:[\\s/][^<>]*)?>`).exec(rest.slice(0, BATCH));
      if (!m) {
        if (rest.length > BATCH) throw new BadXlsx();
        continue;
      }
      if (m[0].endsWith('/>')) return;
      open = m[0];
      prefix = m[1]!;
      rest = rest.slice(m.index + open.length);
    }
    if (rest.length < need) continue;
    const end = lastEnd();
    need = end ? BATCH : rest.length * 2;
    if (end) {
      yield take(end);
      await new Promise((r) => setTimeout(r));
    } else if (need > MAX_ELEMENT) throw new BadXlsx();
  }
  // Нет закрывающего тега — часть обрезана.
  if (!open || !rest.includes(`</${prefix}${root}>`)) throw new BadXlsx();
  yield take(lastEnd());
}

/** Текст строки: <t> и прогоны <r><t>; фонетические подсказки (<rPh>) пропускаются. */
function richText(si: Element): string {
  let out = '';
  for (const c of si.children) {
    if (c.localName === 't') out += c.textContent ?? '';
    else if (c.localName === 'r') for (const t of kids(c, 't')) out += t.textContent ?? '';
  }
  return out;
}

/** «BC12» → индекс колонки (0 — A). */
function colIndex(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const ch = ref.charCodeAt(i);
    if (ch < 65 || ch > 90) break;
    n = n * 26 + (ch - 64);
  }
  return n - 1;
}

/** 0 → A, 26 → AA. */
export function colLetter(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// ---------- Стили: какие ячейки — даты, какая у ячейки заливка ----------

/** Встроенные форматы дат и времени. */
const builtinDate = (id: number) => (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58);

/** Свой формат — дата / время: в нём есть d, m, y, h, s вне кавычек и квадратных скобок. */
const isDateFormat = (code: string) => /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')) && !/general/i.test(code);

interface Styles {
  /** По индексу стиля ячейки (атрибут s). */
  date: boolean[];
  fill: (string | undefined)[];
}

function readStyles(text: string | undefined): Styles {
  if (!text) return { date: [], fill: [] };
  const doc = xml(text);
  const custom = new Map(all(doc, 'numFmt').map((f) => [Number(f.getAttribute('numFmtId')), f.getAttribute('formatCode') ?? '']));
  const fills = all(doc, 'fills').flatMap((list) => kids(list, 'fill')).map((f) => {
    const pattern = kids(f, 'patternFill')[0];
    const rgb = pattern?.getAttribute('patternType') === 'solid' ? kids(pattern, 'fgColor')[0]?.getAttribute('rgb') : null;
    // ARGB: первые два знака — прозрачность.
    return rgb && /^[0-9a-f]{8}$/i.test(rgb) ? `#${rgb.slice(2).toLowerCase()}` : undefined;
  });
  const xfs = all(doc, 'cellXfs').flatMap((list) => kids(list, 'xf'));
  return {
    date: xfs.map((xf) => {
      const id = Number(xf.getAttribute('numFmtId') ?? 0);
      return custom.has(id) ? isDateFormat(custom.get(id)!) : builtinDate(id);
    }),
    fill: xfs.map((xf) => fills[Number(xf.getAttribute('fillId') ?? 0)]),
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Число Excel → «дд.мм.гггг[ чч:мм[:сс]]»; меньше суток — только время. */
function dateText(serial: number, date1904: boolean): string {
  const ms = Math.round((serial + (date1904 ? 1462 : 0)) * 86_400_000);
  const d = new Date(Date.UTC(1899, 11, 30) + ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const secs = Math.round((ms % 86_400_000) / 1000);
  const time = secs ? ` ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}${d.getUTCSeconds() ? `:${pad(d.getUTCSeconds())}` : ''}` : '';
  if (serial < 1) return time.trim() || '00:00';
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}${time}`;
}

/** Число, как его показал бы Excel в формате «Общий»: без хвостов двоичной дроби и без экспоненты. */
function numberText(raw: string): string {
  if (/^-?\d+$/.test(raw)) return raw;
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  return Number(n.toPrecision(15)).toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 15 });
}

// ---------- Книга ----------

async function readSheet(name: string, chunks: AsyncGenerator<string>, book: Reading, strings: string[], styles: Styles, date1904: boolean): Promise<XlsxSheet> {
  const cells: { r: number; c: number; text: string; fill?: string }[] = [];
  let truncated = false;
  let nextRow = 0;
  /** Строк с текстом. */
  let filled = 0;
  /** Прочитано достаточно: остаток листа не разбирается. */
  let full = false;
  for await (const rows of elements(chunks, 'worksheet', 'row')) {
    for (const row of rows) {
      full = filled > MAX_ROWS || cells.length >= MAX_CELLS || book.rows-- <= 0;
      if (full) break;
      let withText = false;
      // Без номера строки (так пишут некоторые программы) — следующая по порядку.
      const r = row.hasAttribute('r') ? Number(row.getAttribute('r')) - 1 : nextRow;
      nextRow = r + 1;
      let nextCol = 0;
      for (const c of kids(row, 'c')) {
        const ci = c.hasAttribute('r') ? colIndex(c.getAttribute('r')!) : nextCol;
        nextCol = ci + 1;
        if (ci >= MAX_COLS) {
          truncated = true;
          continue;
        }
        const type = c.getAttribute('t') ?? 'n';
        const style = Number(c.getAttribute('s') ?? 0);
        const v = kids(c, 'v')[0]?.textContent ?? '';
        let value = '';
        if (type === 's') value = strings[Number(v)] ?? '';
        else if (type === 'inlineStr') value = kids(c, 'is').map(richText).join('');
        else if (type === 'str') value = v;
        else if (type === 'b') value = v === '1' ? 'да' : 'нет'; // i18n-ignore
        else if (type === 'n' && v !== '') value = styles.date[style] ? dateText(Number(v), date1904) : numberText(v);
        // 'd' — дата ISO 8601 (редкость), 'e' — ошибка формулы: значения нет.
        else if (type === 'd') value = v;
        const fill = styles.fill[style];
        if (value !== '') withText = true;
        if ((value !== '' || fill) && cells.length < MAX_CELLS) cells.push({ r, c: ci, text: value, fill });
      }
      if (withText) filled++;
    }
    if (full) break;
  }
  if (full) truncated = true;

  // Колонки — до самой правой с текстом; строки — те, где есть текст или заливка в этих колонках.
  const width = cells.reduce((w, x) => (x.text !== '' ? Math.max(w, x.c + 1) : w), 0);
  const byRow = new Map<number, typeof cells>();
  for (const x of cells) {
    if (x.c >= width) continue;
    const line = byRow.get(x.r);
    if (line) line.push(x);
    else byRow.set(x.r, [x]);
  }
  const order = [...byRow.keys()].sort((a, b) => a - b);
  if (order.length > MAX_ROWS) truncated = true;
  const rows: string[][] = [];
  const fills = new Map<string, string>();
  for (const r of order.slice(0, MAX_ROWS)) {
    const line = Array.from({ length: width }, () => '');
    for (const x of byRow.get(r)!) {
      line[x.c] = x.text;
      if (x.fill) fills.set(`${rows.length}:${x.c}`, x.fill);
    }
    rows.push(line);
  }
  return { name, width, rows, fills, truncated };
}

/** Листы книги .xlsx, в порядке книги; пустые (без текста) пропускаются. */
export async function readXlsx(file: Blob, signal?: AbortSignal): Promise<XlsxSheet[]> {
  const book: Reading = { left: MAX_BOOK, rows: MAX_SCAN, signal };
  const buf = await file.arrayBuffer();
  const parts = zipParts(buf);
  const text = async (path: string) => {
    const p = parts.get(path);
    return p ? partText(buf, p, book) : undefined;
  };
  const workbookXml = await text('xl/workbook.xml');
  if (!workbookXml) throw new BadXlsx();
  const workbook = xml(workbookXml);
  const relsXml = await text('xl/_rels/workbook.xml.rels');
  const targets = new Map(relsXml ? all(xml(relsXml), 'Relationship').map((r) => [r.getAttribute('Id') ?? '', r.getAttribute('Target') ?? '']) : []);
  const shared = parts.get('xl/sharedStrings.xml');
  const strings: string[] = [];
  if (shared) {
    for await (const list of elements(partChunks(buf, shared, book), 'sst', 'si')) {
      for (const si of list) strings.push(richText(si));
      // Столько разных строк в книге до 30 МБ не бывает: файл раздут.
      if (strings.length > MAX_SCAN) throw new BadXlsx();
    }
  }
  const styles = readStyles(await text('xl/styles.xml'));
  const date1904 = all(workbook, 'workbookPr').some((p) => ['1', 'true'].includes(p.getAttribute('date1904') ?? ''));

  const sheets: XlsxSheet[] = [];
  for (const sh of all(workbook, 'sheet')) {
    const rid = sh.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ?? sh.getAttribute('r:id') ?? '';
    const target = targets.get(rid);
    // Только листы с ячейками: диаграммы на отдельном листе лежат в chartsheets/.
    if (!target || !/worksheets\//.test(target)) continue;
    const part = parts.get(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    if (!part) continue;
    const sheet = await readSheet(sh.getAttribute('name') ?? '', partChunks(buf, part, book), book, strings, styles, date1904);
    if (sheet.rows.length) sheets.push(sheet);
  }
  return sheets;
}
