import { createHash, createPublicKey, verify } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, inflateRawSync } from 'node:zlib';
import { WACZ_META_PAGES_MAX, WACZ_META_RAW_MAX, type WaczMetaView, type WaczVerifyView } from '@ft/shared';

// WACZ (ZIP с datapackage.json и записями WARC в archive/) — проверка подключаемого готового архива и чтение его
// метаданных для окна «Сведения об архиве». Файл читается выборочно (конец — каталог ZIP, затем нужные элементы),
// целиком в память не попадает; источник — файл на диске или любой поток с Range (Google Диск, ссылка Диска).
// Всё прочитанное — данные чужого файла: размеры и длины ограничены, JSON разбирается в try.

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

/** Откуда читать: размер и кусок [pos, pos + len). Кусок короче len — ошибка источника. */
export interface ZipSource {
  size: number;
  read(pos: number, len: number): Promise<Buffer>;
  /** Кусок [start, end] потоком — для чтения файлов архива целиком (проверка sha256). */
  stream(start: number, end: number): Promise<NodeJS.ReadableStream>;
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
/** JSON-элементы (datapackage, digest) больше этого не читаются. */
const MAX_JSON = 4 * 1024 * 1024;
/** pages.jsonl больше этого не читается (в нём бывает полный текст страниц). */
const MAX_PAGES = 16 * 1024 * 1024;
/** Строка pages.jsonl длиннее этого (полный текст страницы) не разбирается — страница только считается. */
const MAX_PAGE_LINE = 1024 * 1024;

interface Entry {
  name: string;
  method: number;
  compressed: number;
  size: number;
  offset: number;
}

/** Источник с запомненным концом файла: каталог ZIP небольших архивов целиком лежит в нём — второго запроса нет. */
function withTail(src: ZipSource, tailStart: number, tail: Buffer): ZipSource {
  return {
    size: src.size,
    read: (pos, len) => (pos >= tailStart && pos + len <= tailStart + tail.length
      ? Promise.resolve(tail.subarray(pos - tailStart, pos - tailStart + len))
      : src.read(pos, len)),
    stream: (start, end) => src.stream(start, end),
  };
}

/** Каталог ZIP из конца файла (с ZIP64). Ответ — элементы и источник с запомненным концом. */
async function readCentralDirectory(src0: ZipSource): Promise<{ entries: Entry[]; src: ZipSource }> {
  const fileSize = src0.size;
  if (fileSize < 22) throw new WaczRefused('файл слишком мал для ZIP');
  const tailStart = Math.max(0, fileSize - TAIL);
  const tail = await src0.read(tailStart, fileSize - tailStart);
  const src = withTail(src0, tailStart, tail);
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
    if (pos + 56 > fileSize) throw new WaczRefused('каталог ZIP повреждён');
    const rec = await src.read(pos, 56);
    if (rec.readUInt32LE(0) !== EOCD64) throw new WaczRefused('нет записи ZIP64');
    count = Number(rec.readBigUInt64LE(32));
    cdSize = Number(rec.readBigUInt64LE(40));
    cdOffset = Number(rec.readBigUInt64LE(48));
  }
  if (cdSize > MAX_CD || cdOffset + cdSize > fileSize) throw new WaczRefused('каталог ZIP повреждён');
  const cd = await src.read(cdOffset, cdSize);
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
    if (p + 46 + nameLen + extraLen > cd.length) throw new WaczRefused('каталог ZIP повреждён');
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    // ZIP64 extra (0x0001): 64-битные размеры и смещение — в порядке полей, равных 0xFFFFFFFF.
    let e = p + 46 + nameLen;
    const end = e + extraLen;
    while (e + 4 <= end) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff && q + 8 <= end) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (compressed === 0xffffffff && q + 8 <= end) { compressed = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (offset === 0xffffffff && q + 8 <= end) { offset = Number(cd.readBigUInt64LE(q)); }
      }
      e += 4 + len;
    }
    entries.push({ name, method, compressed, size, offset });
    p = end + commentLen;
  }
  return { entries, src };
}

async function readEntry(src: ZipSource, e: Entry, max: number): Promise<Buffer> {
  if (e.size > max || e.compressed > max) throw new WaczRefused(`${e.name} слишком велик`);
  if (e.offset + 30 > src.size) throw new WaczRefused('элемент ZIP повреждён');
  const head = await src.read(e.offset, 30);
  if (head.readUInt32LE(0) !== LFH) throw new WaczRefused('элемент ZIP повреждён');
  const dataAt = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  if (dataAt + e.compressed > src.size) throw new WaczRefused('элемент ZIP повреждён');
  const raw = e.compressed ? await src.read(dataAt, e.compressed) : Buffer.alloc(0);
  if (e.method === 0) return raw;
  if (e.method === 8) {
    try {
      return inflateRawSync(raw, { maxOutputLength: max });
    } catch {
      throw new WaczRefused(`${e.name} не распаковывается`);
    }
  }
  throw new WaczRefused(`неизвестное сжатие элемента ZIP (${e.method})`);
}

const isoOrNull = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const httpUrl = (v: unknown) => (typeof v === 'string' && /^https?:\/\//i.test(v) && v.length <= 4096 ? v : null);
const str = (v: unknown, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : null);

function parseObject(buf: Buffer, what: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new WaczRefused(`${what} не читается`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new WaczRefused(`${what} не объект`);
  return v as Record<string, unknown>;
}

/** Страницы из pages/pages.jsonl; null — его нет, он слишком велик или не читается. */
async function readPages(src: ZipSource, byName: Map<string, Entry>): Promise<WaczMetaView['pages']> {
  const e = byName.get('pages/pages.jsonl');
  if (!e || e.size > MAX_PAGES || e.compressed > MAX_PAGES) return null;
  let buf: Buffer;
  try {
    buf = await readEntry(src, e, MAX_PAGES);
  } catch (err) {
    if (err instanceof WaczRefused) return null;
    throw err;
  }
  // Разбор идёт в общем потоке сервера, а файл чужой и до 16 МиБ: JSON разбирается только у строк, которые попадут
  // в список; остальные лишь считаются (поиск перевода строки в буфере) — иначе один архив с миллионом строк
  // останавливал бы сервер на секунды.
  const list: NonNullable<WaczMetaView['pages']>['list'] = [];
  let total = 0;
  for (let pos = 0; pos < buf.length;) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl < 0 ? buf.length : nl;
    const from = pos;
    pos = end + 1;
    if (list.length >= WACZ_META_PAGES_MAX) {
      // Заголовок файла — первая строка, он уже позади: непустая строка — страница.
      if (end - from > 2) total++;
      continue;
    }
    if (end - from > MAX_PAGE_LINE) {
      total++;
      continue;
    }
    let o: Record<string, unknown> | null;
    try {
      o = JSON.parse(buf.toString('utf8', from, end)) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    // Первая строка — заголовок файла (format: json-pages-1.0), не страница.
    const url = str(o?.url, 4096);
    if (!o || !url) continue;
    total++;
    list.push({ url, title: str(o.title, 500), ts: isoOrNull(o.ts) });
  }
  return { total, list };
}

/** Структура WACZ и datapackage.json; не WACZ — WaczRefused. */
async function openWacz(src0: ZipSource) {
  if (src0.size < 4) throw new WaczRefused('файл слишком мал для ZIP');
  const head = await src0.read(0, 4);
  if (head.readUInt32LE(0) !== LFH) throw new WaczRefused('не ZIP');
  const { entries, src } = await readCentralDirectory(src0);
  // Два элемента с одним именем разные программы читают по-разному (первый или последний): подпись и сведения
  // относились бы к одному описанию, а воспроизводилось бы другое.
  for (const name of ['datapackage.json', 'datapackage-digest.json']) {
    if (entries.filter((e) => e.name === name).length > 1) throw new WaczRefused(`в архиве несколько ${name}`);
  }
  const dpEntry = entries.find((e) => e.name === 'datapackage.json');
  if (!dpEntry) throw new WaczRefused('нет datapackage.json');
  const warcs = entries.filter((e) => /^archive\/[^/]+\.warc(\.gz)?$/i.test(e.name)).length;
  if (!warcs) throw new WaczRefused('нет записей WARC в archive/');
  const dpBytes = await readEntry(src, dpEntry, MAX_JSON);
  const pkg = parseObject(dpBytes, 'datapackage.json');
  const info: WaczInfo = { mainUrl: httpUrl(pkg.mainPageURL), capturedAt: isoOrNull(pkg.mainPageDate) ?? isoOrNull(pkg.created), warcs };
  return { src, entries, dpBytes, pkg, info };
}

/** Источник — файл на диске. */
async function withFile<T>(path: string, fn: (src: ZipSource) => Promise<T>): Promise<T> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    return await fn({
      size,
      async read(pos, len) {
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, pos);
        if (bytesRead !== len) throw new WaczRefused('файл обрывается');
        return buf;
      },
      stream: async (start, end) => fh.createReadStream({ start, end, autoClose: false }),
    });
  } finally {
    await fh.close();
  }
}

/** Проверить WACZ в файле path; не WACZ — WaczRefused. */
export function inspectWacz(path: string): Promise<WaczInfo> {
  return withFile(path, inspectWaczSource);
}

/** Проверить WACZ из любого источника (файл папки воркера кусками через туннель); не WACZ — WaczRefused. */
export async function inspectWaczSource(src0: ZipSource): Promise<WaczInfo> {
  const { src, entries, info, pkg } = await openWacz(src0);
  // ArchiveWeb.page не пишет mainPageURL / mainPageDate, а created у него — начало сессии записи, не снимок:
  // тогда адрес и время — первой страницы из pages.jsonl.
  if (info.mainUrl && isoOrNull(pkg.mainPageDate)) return info;
  const first = (await readPages(src, new Map(entries.map((e) => [e.name, e]))))?.list[0];
  if (!first) return info;
  const url = info.mainUrl ?? httpUrl(first.url);
  return { ...info, mainUrl: url, capturedAt: isoOrNull(pkg.mainPageDate) ?? (url === first.url ? first.ts : null) ?? info.capturedAt };
}

/**
 * Источник из «открыть кусок потоком» (хранилище сервера, Google Диск, ссылка Диска): каждый read — один запрос с
 * Range. Кусок короче запрошенного — ошибка (файл подменили или оборвали).
 */
export function rangeSource(size: number, openRange: (r: { start: number; end: number }) => Promise<NodeJS.ReadableStream>): ZipSource {
  return {
    size,
    stream: (start, end) => openRange({ start, end }),
    async read(pos, len) {
      if (len === 0) return Buffer.alloc(0);
      const body = await openRange({ start: pos, end: pos + len - 1 });
      const chunks: Buffer[] = [];
      let got = 0;
      try {
        for await (const c of body as AsyncIterable<Buffer>) {
          chunks.push(c);
          got += c.length;
          if (got >= len) break;
        }
      } finally {
        (body as { destroy?: () => void }).destroy?.();
      }
      const buf = Buffer.concat(chunks);
      if (buf.length < len) throw new WaczRefused('файл обрывается');
      return buf.subarray(0, len);
    },
  };
}

const pretty = (buf: Buffer) => {
  let text: string;
  try {
    text = JSON.stringify(JSON.parse(buf.toString('utf8')), null, 2);
  } catch {
    text = buf.toString('utf8');
  }
  return text.length > WACZ_META_RAW_MAX ? `${text.slice(0, WACZ_META_RAW_MAX)}\n…` : text;
};

/** Подпись ArchiveWeb.page / authsign: ECDSA (P-384) по SHA-256 строки hash, подпись — r‖s в base64, ключ — SPKI DER. */
function checkSignature(signed: Record<string, unknown>, hash: string): { valid: boolean | null; keyFingerprint: string | null } {
  const sig = str(signed.signature, 4096);
  const pub = str(signed.publicKey, 4096);
  if (!sig || !pub) return { valid: null, keyFingerprint: null };
  try {
    const der = Buffer.from(pub, 'base64');
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    const fp = createHash('sha256').update(der).digest('hex');
    if (key.asymmetricKeyType !== 'ec') return { valid: null, keyFingerprint: fp };
    return { valid: verify('sha256', Buffer.from(hash), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64')), keyFingerprint: fp };
  } catch {
    return { valid: null, keyFingerprint: null };
  }
}

const KNOWN = new Set(['profile', 'resources', 'wacz_version', 'software', 'created', 'modified', 'title', 'description', 'mainPageURL', 'mainPageDate']);

/** Метаданные WACZ для окна «Сведения об архиве»; не WACZ — WaczRefused. */
export async function readWaczMeta(src0: ZipSource): Promise<WaczMetaView> {
  const { src, entries, dpBytes, pkg } = await openWacz(src0);
  const byName = new Map(entries.map((e) => [e.name, e]));

  const resources = (Array.isArray(pkg.resources) ? pkg.resources : []).slice(0, 1000).flatMap((r): WaczMetaView['resources'] => {
    if (!r || typeof r !== 'object') return [];
    const o = r as Record<string, unknown>;
    const path = str(o.path, 1000);
    if (!path) return [];
    const bytes = typeof o.bytes === 'number' && Number.isFinite(o.bytes) ? o.bytes : null;
    const e = byName.get(path);
    return [{ path, bytes, hash: str(o.hash, 200), check: !e ? 'missing' : bytes !== null && e.size !== bytes ? 'size' : 'ok' }];
  });

  const extra = Object.entries(pkg)
    .filter(([k, v]) => !KNOWN.has(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'))
    .slice(0, 50)
    .map(([k, v]) => ({ key: k.slice(0, 200), value: String(v).slice(0, 2000) }));

  let digest: WaczMetaView['digest'] = null;
  let digestRaw: string | null = null;
  const dgEntry = byName.get('datapackage-digest.json');
  if (dgEntry) {
    try {
      const dgBytes = await readEntry(src, dgEntry, MAX_JSON);
      digestRaw = pretty(dgBytes);
      const dg = parseObject(dgBytes, 'datapackage-digest.json');
      const actual = `sha256:${createHash('sha256').update(dpBytes).digest('hex')}`;
      const signedData = dg.signedData && typeof dg.signedData === 'object' ? (dg.signedData as Record<string, unknown>) : null;
      // Подписан хеш из signedData; он же должен быть хешем самого datapackage.json.
      const signedHash = str(signedData?.hash, 200);
      digest = {
        hashOk: str(dg.hash, 200) === actual && (!signedHash || signedHash === actual),
        signed: signedData && signedHash ? {
          ...checkSignature(signedData, signedHash),
          created: str(signedData.created, 100),
          software: str(signedData.software, 500),
          domain: str(signedData.domain, 300),
        } : null,
      };
    } catch (e) {
      if (!(e instanceof WaczRefused)) throw e;
      digest = { hashOk: false, signed: null };
    }
  }

  const pages = await readPages(src, byName);

  return {
    title: str(pkg.title, 500),
    description: str(pkg.description, 4000),
    software: str(pkg.software, 500),
    created: isoOrNull(pkg.created),
    modified: isoOrNull(pkg.modified),
    waczVersion: str(pkg.wacz_version, 50),
    mainPageUrl: httpUrl(pkg.mainPageURL),
    mainPageDate: isoOrNull(pkg.mainPageDate),
    extra,
    resources,
    entries: entries.length,
    size: src.size,
    digest,
    pages,
    raw: { datapackage: pretty(dpBytes), digest: digestRaw },
  };
}

/** Метаданные WACZ из файла на диске (тесты). */
export function readWaczMetaFile(path: string): Promise<WaczMetaView> {
  return withFile(path, readWaczMeta);
}

/** Проверка sha256: распаковать можно не больше этого и не больше VERIFY_OUT_RATIO размеров самого файла. */
const VERIFY_MIN_OUT = 2 * 1024 ** 3;
const VERIFY_OUT_RATIO = 16;

/** Где в файле лежат данные элемента ZIP (после локального заголовка). */
async function dataStart(src: ZipSource, e: Entry): Promise<number> {
  if (e.offset + 30 > src.size) throw new WaczRefused('элемент ZIP повреждён');
  const head = await src.read(e.offset, 30);
  if (head.readUInt32LE(0) !== LFH) throw new WaczRefused('элемент ZIP повреждён');
  const at = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  if (at + e.compressed > src.size) throw new WaczRefused('элемент ZIP повреждён');
  return at;
}

/** Содержимое элемента не то, что записано в каталоге ZIP (распаковалось больше заявленного). */
class EntryMismatch extends Error {}

/** Ошибка распаковки: данные элемента испорчены (а не источник оборвался). */
const zlibError = (e: unknown) => typeof (e as { code?: unknown }).code === 'string' && /^Z_/.test((e as { code: string }).code);

/**
 * sha256 содержимого элемента (распакованного) потоком; null — содержимое не то, что записано (не распаковывается,
 * размер не сходится). Сбой чтения самого файла (сеть до Google, файл убрали) — исключение, а не null: иначе целый
 * архив показывался бы испорченным.
 */
async function entrySha256(src: ZipSource, e: Entry, onBytes: (n: number) => void, signal: AbortSignal): Promise<string | null> {
  const hash = createHash('sha256');
  if (!e.compressed) return e.size ? null : hash.digest('hex');
  if (e.method !== 0 && e.method !== 8) return null;
  const at = await dataStart(src, e);
  let read = 0;
  let out = 0;
  const count = new Transform({
    transform(c: Buffer, _enc, cb) {
      // Источник может отдать больше (ответ без Range) — лишнее не берётся.
      const take = c.subarray(0, Math.max(0, e.compressed - read));
      read += take.length;
      onBytes(take.length);
      cb(null, take);
    },
  });
  const sink = new Writable({
    write(c: Buffer, _enc, cb) {
      out += c.length;
      // Больше, чем записано в каталоге, — дальше не распаковывается («бомба» в маленьком файле).
      if (out > e.size) return cb(new EntryMismatch());
      hash.update(c);
      cb();
    },
  });
  const body = await src.stream(at, at + e.compressed - 1);
  try {
    if (e.method === 8) await pipeline(body, count, createInflateRaw(), sink, { signal });
    else await pipeline(body, count, sink, { signal });
  } catch (err) {
    if (signal.aborted) throw err;
    if (err instanceof EntryMismatch) return null;
    // Не распаковывается при полностью прочитанных данных — содержимое не то; оборвалось раньше — сбой источника.
    if (zlibError(err) && (read === e.compressed || (err as { code: string }).code !== 'Z_BUF_ERROR')) return null;
    throw err;
  }
  if (read < e.compressed) throw new Error(`источник отдал ${read} байт из ${e.compressed}`);
  return out === e.size ? hash.digest('hex') : null;
}

/**
 * Проверка sha256 файлов из resources datapackage.json: каждый читается целиком (у элемента ZIP — потоком по его
 * куску файла). onTotal — сколько байт предстоит прочитать, onBytes — прочитано ещё n. Не WACZ — WaczRefused.
 */
export async function verifyWaczResources(
  src0: ZipSource, signal: AbortSignal, onTotal: (total: number) => void, onBytes: (n: number) => void,
): Promise<WaczVerifyView['files']> {
  const { src, entries, pkg } = await openWacz(src0);
  const byName = new Map(entries.map((e) => [e.name, e]));
  const list = (Array.isArray(pkg.resources) ? pkg.resources : []).slice(0, 1000).flatMap((r) => {
    if (!r || typeof r !== 'object') return [];
    const o = r as Record<string, unknown>;
    const path = str(o.path, 1000);
    if (!path) return [];
    const m = typeof o.hash === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(o.hash) : null;
    return [{ path, want: m ? m[1]!.toLowerCase() : null, entry: byName.get(path) }];
  });
  onTotal([...new Set(list.flatMap((x) => (x.want && x.entry ? [x.entry] : [])))].reduce((n, e) => n + e.compressed, 0));
  // Каждый элемент ZIP читается один раз, сколько бы строк resources на него ни ссылалось, а всего распаковывается
  // не больше, чем весит файл на диске с запасом (сжатые deflate WARC и индексы): чужой файл в мегабайт с повторами
  // и «бомбами» иначе занимал бы проверку на часы.
  const sums = new Map<Entry, string | null>();
  const limit = Math.max(VERIFY_MIN_OUT, src.size * VERIFY_OUT_RATIO);
  let unpacked = 0;
  const files: WaczVerifyView['files'] = [];
  for (const x of list) {
    if (!x.entry) files.push({ path: x.path, result: 'missing' });
    else if (!x.want) files.push({ path: x.path, result: 'skipped' });
    else {
      if (!sums.has(x.entry)) {
        unpacked += x.entry.size;
        if (unpacked > limit) throw new WaczRefused('файлы архива распаковываются в слишком большой объём');
        sums.set(x.entry, await entrySha256(src, x.entry, onBytes, signal));
      }
      files.push({ path: x.path, result: sums.get(x.entry) === x.want ? 'ok' : 'bad' });
    }
  }
  return files;
}
