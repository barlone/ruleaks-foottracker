import { ERR_INVALID_PASSWORD, Uint8ArrayReader, Writer, ZipReader, type Entry, type FileEntry } from '@zip.js/zip.js';
import { EXPORT_VERSION, ExportDossier, ExportInvestigation, ExportMeta, ExportRelation, ExportSearch } from '@ft/shared';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { archivePassword } from './password.ts';

// Чтение файла экспорта: версия по имени version.vN (без пароля), затем расшифровка и проверка Zod-схемами
// из packages/shared/src/export.ts. Ошибки — ImportError с машиночитаемым кодом (роутер отдаёт его в message).

/** IMPORT_BUSY — на сервере уже ждут импорта файлы на общий предел памяти (export/uploads.ts): повторить позже. */
export type ImportErrorCode = 'BAD_FILE' | 'UNSUPPORTED_VERSION' | 'NEED_PASSWORD' | 'BAD_PASSWORD' | 'FILE_TOO_LARGE' | 'UPLOAD_EXPIRED' | 'IMPORT_BUSY';

export class ImportError extends Error {
  constructor(public readonly code: ImportErrorCode, detail?: string) {
    super(code);
    if (detail) this.cause = detail;
  }
}

export interface ExportPackage {
  unpackedBytes: number;
  meta: ExportMeta;
  dossiers: ExportDossier[];
  investigation: ExportInvestigation | null;
  relations: ExportRelation[];
  searches: ExportSearch[];
  /** Изображения по пути в архиве. */
  media: Map<string, { mime: string; bytes: Uint8Array }>;
}

export const MAX_IMPORT_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_ENTRIES = 20_000;
/**
 * Предел распакованного объёма — защита от «zip-бомбы». Картинки в файле экспорта лежат без сжатия, так что настоящий
 * файл распаковывается примерно в свой размер: предел — 2 × MAX_IMPORT_BYTES.
 */
export const MAX_UNPACKED = 128 * 1024 * 1024;

/**
 * Предел на весь JSON файла (всё, кроме media/): в отличие от картинок, его приходится разбирать, а разобранное
 * занимает в разы больше памяти, чем текст. Тот же предел соблюдает экспорт (build.ts).
 */
export const MAX_JSON_BYTES = 32 * 1024 * 1024;
/** И на число значений в нём: текст из одних «[]» при том же объёме дал бы десятки миллионов объектов. */
export const MAX_JSON_VALUES = 3_000_000;

/**
 * Предел записей, которые импорт заведёт в базе за одну транзакцию (досье, элементы, теги, связи, факты…). По объёму
 * JSON их поместились бы сотни тысяч, и транзакция держала бы соединение и блокировки минутами. Запись, на которую
 * уходит несколько запросов, считается за несколько. Тот же предел соблюдает экспорт (validateContent).
 */
export const MAX_RECORDS = 50_000;

export function countRecords({ dossiers, investigation: inv, relations, searches }: Pick<ExportPackage, 'dossiers' | 'investigation' | 'relations' | 'searches'>): number {
  const sum = <T,>(list: T[], of: (x: T) => number) => list.reduce((n, x) => n + of(x), 0);
  return sum(dossiers, (d) => 10 + d.items.length + d.members.length + 2 * d.tags.length)
    + 5 * relations.length + searches.length
    + (inv
      ? 2 * inv.tags.length + inv.nodes.length + sum(inv.edges, (e) => 1 + e.facts.length) + sum(inv.facts, (f) => 1 + f.nodes.length)
        + sum(inv.hypotheses, (h) => 1 + h.evidence.length + (h.args?.length ?? 0))
      : 0);
}

/** Сколько значений в разобранном JSON; дальше limit не считает. Без рекурсии: вложенность выбирает автор файла. */
export function countValues(root: unknown, limit: number): number {
  const stack: unknown[] = [root];
  let n = 1;
  while (stack.length && n <= limit) {
    const v = stack.pop();
    if (!v || typeof v !== 'object') continue;
    for (const x of Array.isArray(v) ? v : Object.values(v)) {
      if (x === undefined) continue;
      n++;
      if (x && typeof x === 'object') stack.push(x);
    }
  }
  return n;
}

/**
 * Убирает символ U+0000 из строк разобранного JSON: PostgreSQL не принимает его ни в text, ни в jsonb, и импорт падал бы
 * посреди записи. Объект правится на месте; без рекурсии, как countValues.
 */
export function stripNul(root: unknown): unknown {
  if (typeof root === 'string') return root.replaceAll('\0', '');
  const stack: unknown[] = [root];
  while (stack.length) {
    const v = stack.pop() as Record<string, unknown> | null;
    if (!v || typeof v !== 'object') continue;
    for (const k of Object.keys(v)) {
      let x = v[k];
      if (typeof x === 'string' && x.includes('\0')) x = v[k] = x.replaceAll('\0', '');
      if (k.includes('\0')) {
        delete v[k];
        v[k.replaceAll('\0', '')] = x;
      }
      if (x && typeof x === 'object') stack.push(x);
    }
  }
  return root;
}

const isFile = (e: Entry): e is FileEntry => !e.directory;

const tooLarge = () => new ImportError('FILE_TOO_LARGE', 'распакованный объём больше предела');

/**
 * Распакованные байты с общим бюджетом на весь архив. Размерам из каталога архива верить нельзя: их пишет автор
 * файла, а Uint8ArrayWriter к тому же сразу выделяет память под заявленный размер. Здесь память растёт только по
 * мере распаковки, и чтение обрывается, как только бюджет исчерпан.
 */
class LimitedWriter extends Writer<Uint8Array> {
  private chunks: Uint8Array[] = [];
  constructor(private readonly budgets: { left: number }[]) {
    super();
  }
  override async writeUint8Array(array: Uint8Array): Promise<void> {
    for (const b of this.budgets) {
      b.left -= array.length;
      if (b.left < 0) throw tooLarge();
    }
    this.chunks.push(array.slice()); // буфер куска zip.js может переиспользовать
  }
  override async getData(): Promise<Uint8Array> {
    return Buffer.concat(this.chunks);
  }
}

/** Разбор — процессорное время и память: сервер вызывает его в отдельном потоке (parse.ts). */
export async function readPackage(bytes: Uint8Array, password: string): Promise<ExportPackage> {
  if (bytes.byteLength > MAX_IMPORT_BYTES) throw tooLarge();
  const zip = new ZipReader(new Uint8ArrayReader(bytes));
  try {
    let entries: FileEntry[];
    try {
      entries = [];
      let count = 0;
      for await (const entry of zip.getEntriesGenerator()) {
        if (++count > MAX_ENTRIES) throw new ImportError('FILE_TOO_LARGE');
        if (isFile(entry)) entries.push(entry);
      }
    } catch (e) {
      if (e instanceof ImportError) throw e;
      throw new ImportError('BAD_FILE', 'не ZIP-архив');
    }
    // Заявленный объём — быстрый отказ до распаковки; фактический считает LimitedWriter.
    if (entries.reduce((n, e) => n + e.uncompressedSize, 0) > MAX_UNPACKED) throw tooLarge();
    const budget = { left: MAX_UNPACKED };
    const jsonBudget = { left: MAX_JSON_BYTES };
    let values = MAX_JSON_VALUES;
    const bytesOf = (e: FileEntry, password: string) => e.getData(new LimitedWriter([budget]), { password });
    const textOf = async (e: FileEntry, password: string) =>
      new TextDecoder().decode(await e.getData(new LimitedWriter([budget, jsonBudget]), { password }));

    // Версия формата — по имени файла, без расшифровки.
    const versions = entries.flatMap((e) => /^version\.v(\d{1,3})$/.exec(e.filename)?.[1] ?? []).map(Number);
    if (versions.length !== 1) throw new ImportError('BAD_FILE', 'нет version.vN');
    if (versions[0] !== EXPORT_VERSION) throw new ImportError('UNSUPPORTED_VERSION', `v${versions[0]}`);

    const byName = new Map(entries.map((e) => [e.filename, e]));
    const metaEntry = byName.get('meta.info');
    if (!metaEntry) throw new ImportError('BAD_FILE', 'нет meta.info');

    // Сначала введённый пароль, затем пустой (файл без пароля открывается и с любым введённым).
    let key: string | null = null;
    let metaText = '';
    for (const p of password ? [password, ''] : ['']) {
      const candidate = await archivePassword(p);
      try {
        metaText = await textOf(metaEntry, candidate);
        key = candidate;
        break;
      } catch (e) {
        if (e instanceof ImportError) throw e;
        if ((e as Error).message !== ERR_INVALID_PASSWORD) throw new ImportError('BAD_FILE', (e as Error).message);
      }
    }
    if (key === null) throw new ImportError(password ? 'BAD_PASSWORD' : 'NEED_PASSWORD');
    const pwd = key;

    const json = async <T,>(path: string, schema: z.ZodType<T>): Promise<T> => {
      const e = byName.get(path);
      if (!e) throw new ImportError('BAD_FILE', `нет ${path}`);
      let value: unknown;
      let hasNul: boolean;
      try {
        const text = path === 'meta.info' ? metaText : await textOf(e, pwd);
        value = JSON.parse(text);
        hasNul = text.includes('\\u0000');
      } catch (err) {
        if (err instanceof ImportError) throw err;
        throw new ImportError('BAD_FILE', `не читается ${path}`);
      }
      values -= countValues(value, values);
      if (values < 0) throw tooLarge();
      if (hasNul) value = stripNul(value);
      const r = schema.safeParse(value);
      if (!r.success) throw new ImportError('BAD_FILE', `${path}: ${r.error.issues[0]?.message ?? 'неверный формат'}`);
      return r.data;
    };

    const meta = await json('meta.info', ExportMeta);
    const c = meta.contents;
    const pkg: ExportPackage = {
      unpackedBytes: 0,
      meta,
      dossiers: [],
      investigation: null,
      relations: c.relations ? await json(c.relations.file, ExportRelation.array()) : [],
      searches: [],
      media: new Map(),
    };
    for (const d of c.dossiers) pkg.dossiers.push(await json(d.file, ExportDossier));
    if (c.investigations.length > 1) throw new ImportError('BAD_FILE', 'больше одного расследования');
    for (const i of c.investigations) pkg.investigation = await json(i.file, ExportInvestigation);
    for (const s of c.searches) pkg.searches.push(await json(s.file, ExportSearch));
    for (const m of c.media) {
      const e = byName.get(m.file);
      if (!e) throw new ImportError('BAD_FILE', `нет ${m.file}`);
      const bytes = await bytesOf(e, pwd);
      // Опись сверяется с содержимым: файл подменён или повреждён — пакет не принимается.
      if (bytes.length !== m.size || createHash('sha256').update(bytes).digest('hex') !== m.sha256.toLowerCase()) {
        throw new ImportError('BAD_FILE', `${m.file} не совпадает с описью`);
      }
      pkg.media.set(m.file, { mime: m.mime, bytes });
    }
    pkg.unpackedBytes = MAX_UNPACKED - budget.left;
    checkRefs(pkg);
    return pkg;
  } finally {
    await zip.close();
  }
}

/** Ключи уникальны, корень на месте, uid не повторяются. Ссылки на отсутствующие ключи при импорте просто отбрасываются. */
function checkRefs(pkg: ExportPackage) {
  const bad = (why: string) => {
    throw new ImportError('BAD_FILE', why);
  };
  const keys = pkg.dossiers.map((d) => d.key);
  if (new Set(keys).size !== keys.length) bad('повторяются ключи досье');
  // UUID в PostgreSQL приводятся к нижнему регистру. Совпадения и дубликаты должны определяться одинаково.
  for (const d of pkg.dossiers) if (d.uid) d.uid = d.uid.toLowerCase();
  if (pkg.investigation?.uid) pkg.investigation.uid = pkg.investigation.uid.toLowerCase();
  const uids = pkg.dossiers.flatMap((d) => d.uid ?? []);
  if (new Set(uids).size !== uids.length) bad('повторяются uid досье');
  const skeys = pkg.searches.map((s) => s.key);
  if (new Set(skeys).size !== skeys.length) bad('повторяются ключи снимков');
  const inv = pkg.investigation;
  if (inv) {
    for (const list of [inv.nodes, inv.edges, inv.facts, inv.hypotheses]) {
      const k = list.map((x) => x.key);
      if (new Set(k).size !== k.length) bad('повторяются ключи в расследовании');
    }
  }
  const root = pkg.meta.root;
  if (root.type === 'dossier' ? !keys.includes(root.key) : inv?.key !== root.key) bad('нет корневого объекта');
}
