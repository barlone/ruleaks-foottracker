import { open } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

// Проверка подключаемого готового WACZ (снят другим сервисом: ArchiveWeb.page, Browsertrix, Webrecorder…), до того как
// он станет архивом ссылки досье. WACZ — ZIP с datapackage.json и записями WARC в archive/. Проверяется структура
// (ничем другим плеер файл не откроет, а с чужого компьютера может прийти что угодно) и читается datapackage.json —
// адрес главной страницы и время снимка для записи в досье. Файл читается выборочно (конец — каталог ZIP, затем один
// элемент), целиком в память не попадает.

/** Файл не WACZ (не ZIP, нет datapackage.json или записей WARC) — код WACZ_NOT_WACZ. */
export class WaczRefused extends Error {
  constructor(detail: string) {
    super('WACZ_NOT_WACZ');
    this.detail = detail;
  }
  readonly detail: string;
}

export interface WaczInfo {
  /** Адрес главной страницы архива (mainPageURL), если он записан. */
  mainUrl: string | null;
  /** Время снимка главной страницы (mainPageDate, иначе created), ISO. */
  capturedAt: string | null;
  /** Сколько записей WARC в archive/. */
  warcs: number;
}

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOC = 0x07064b50;
const CDH = 0x02014b50;
const LFH = 0x04034b50;
/** Конец файла, где ищется запись конца каталога (22 байта + комментарий до 64 КБ). */
const TAIL = 22 + 0xffff + 20;
/** Каталог ZIP больше этого — не WACZ (их файлов десятки, а не миллионы). */
const MAX_CD = 32 * 1024 * 1024;
/** datapackage.json больше этого не читается. */
const MAX_DATAPACKAGE = 4 * 1024 * 1024;

interface Entry {
  name: string;
  method: number;
  compressed: number;
  size: number;
  offset: number;
}

/** Каталог ZIP из конца файла (с ZIP64). */
async function readCentralDirectory(read: (pos: number, len: number) => Promise<Buffer>, fileSize: number): Promise<Entry[]> {
  if (fileSize < 22) throw new WaczRefused('файл слишком мал для ZIP');
  const tailStart = Math.max(0, fileSize - TAIL);
  const tail = await read(tailStart, fileSize - tailStart);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new WaczRefused('нет конца каталога ZIP');
  let count = tail.readUInt16LE(at + 10);
  let cdSize = tail.readUInt32LE(at + 12);
  let cdOffset = tail.readUInt32LE(at + 16);
  // ZIP64: поля переполнены — настоящие значения в записи ZIP64, на неё указывает локатор перед EOCD.
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = at - 20;
    if (loc < 0 || tail.readUInt32LE(loc) !== EOCD64_LOC) throw new WaczRefused('нет локатора ZIP64');
    const pos = Number(tail.readBigUInt64LE(loc + 8));
    const rec = await read(pos, 56);
    if (rec.readUInt32LE(0) !== EOCD64) throw new WaczRefused('нет записи ZIP64');
    count = Number(rec.readBigUInt64LE(32));
    cdSize = Number(rec.readBigUInt64LE(40));
    cdOffset = Number(rec.readBigUInt64LE(48));
  }
  if (cdSize > MAX_CD || cdOffset + cdSize > fileSize) throw new WaczRefused('каталог ZIP повреждён');
  const cd = await read(cdOffset, cdSize);
  const entries: Entry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== CDH) throw new WaczRefused('каталог ZIP повреждён');
    const method = cd.readUInt16LE(p + 10);
    let compressed = cd.readUInt32LE(p + 20);
    let size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let offset = cd.readUInt32LE(p + 42);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    // ZIP64 extra (0x0001): 64-битные размеры и смещение — в порядке полей, равных 0xFFFFFFFF.
    let e = p + 46 + nameLen;
    const end = e + extraLen;
    while (e + 4 <= end) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (compressed === 0xffffffff) { compressed = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (offset === 0xffffffff) { offset = Number(cd.readBigUInt64LE(q)); }
      }
      e += 4 + len;
    }
    entries.push({ name, method, compressed, size, offset });
    p = end + commentLen;
  }
  return entries;
}

async function readEntry(read: (pos: number, len: number) => Promise<Buffer>, e: Entry): Promise<Buffer> {
  if (e.size > MAX_DATAPACKAGE || e.compressed > MAX_DATAPACKAGE) throw new WaczRefused('datapackage.json слишком велик');
  const head = await read(e.offset, 30);
  if (head.readUInt32LE(0) !== LFH) throw new WaczRefused('элемент ZIP повреждён');
  const dataAt = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const raw = await read(dataAt, e.compressed);
  if (e.method === 0) return raw;
  if (e.method === 8) return inflateRawSync(raw, { maxOutputLength: MAX_DATAPACKAGE });
  throw new WaczRefused(`неизвестное сжатие элемента ZIP (${e.method})`);
}

const isoOrNull = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

/** Проверить WACZ в файле path; не WACZ — WaczRefused. */
export async function inspectWacz(path: string): Promise<WaczInfo> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const read = async (pos: number, len: number) => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead !== len) throw new WaczRefused('файл обрывается');
      return buf;
    };
    const head = await read(0, 4);
    if (head.readUInt32LE(0) !== LFH) throw new WaczRefused('не ZIP');
    const entries = await readCentralDirectory(read, size);
    const dp = entries.find((e) => e.name === 'datapackage.json');
    if (!dp) throw new WaczRefused('нет datapackage.json');
    const warcs = entries.filter((e) => /^archive\/[^/]+\.warc(\.gz)?$/i.test(e.name)).length;
    if (!warcs) throw new WaczRefused('нет записей WARC в archive/');
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse((await readEntry(read, dp)).toString('utf8')) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof WaczRefused) throw e;
      throw new WaczRefused('datapackage.json не читается');
    }
    if (!pkg || typeof pkg !== 'object') throw new WaczRefused('datapackage.json не объект');
    const main = typeof pkg.mainPageURL === 'string' && /^https?:\/\//i.test(pkg.mainPageURL) && pkg.mainPageURL.length <= 4096 ? pkg.mainPageURL : null;
    return { mainUrl: main, capturedAt: isoOrNull(pkg.mainPageDate) ?? isoOrNull(pkg.created), warcs };
  } finally {
    await fh.close();
  }
}
