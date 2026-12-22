import type { Content, TableCell } from 'pdfmake/interfaces';
import {
  ATTR_PDF_SCANS_MAX, PHOTOS_FIELD, SCANS_FIELD, isUuid, scanDoctypeLabel,
  type AttrPdfRequest, type DeepRow, type LeakCard, type LeakImageField, type LeakTuple, type SearchJob,
} from '@ft/shared';
import { FIELD_ORDER, fieldLabel, headerRows, pickAttr, sectionTitle, shownValue, step2Label } from '../export/attrPick.ts';
import type { Deps, ScanMeta } from '../ports.ts';
import { withEmoji } from './emoji.ts';
import { rowsFit } from './fit.ts';
import { pdfImageKind } from './images.ts';
import { clean } from './markdown.ts';
import { DocumentBudget } from '../limits.ts';
import { Report } from './report.ts';
import { MINT } from './theme.ts';

// PDF-отчёт по результату поиска по атрибутам / геоданным — как страница результата: карточка на утечку,
// в ней записи, разделённые чертой, в записи «АТРИБУТ значение» (в альбомной ориентации — в две колонки, как на
// широком экране); у глубокого поиска — карточка на атрибут и «найдено через …». Сканы документов и фотографии —
// картинками из хранилищ (сервер забирает их сам, как прокси /scans). Карты геолокаций нет — координаты остаются значениями.

/** Иконка «проверенная база» (lucide shield-check), как на странице. */
const SHIELD = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${MINT}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg>`;
/** Картинка скана больше — пропускается (в хранилище бывают многомегабайтные сканы). */
const SCAN_MAX_BYTES = 8 * 1024 * 1024;
const SCAN_CONCURRENCY = 4;

const label = (text: string): Content => ({ text, fontSize: 6.5, color: '#888', characterSpacing: 0.4, margin: [0, 1.3, 0, 0] });

/** Иконка «найдено через» (lucide corner-down-right): стрелок ↪ ↳ в Roboto нет. */
const VIA = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#999999" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 10 5 5-5 5"/><path d="M4 4v7a4 4 0 0 0 4 4h12"/></svg>`;

// eslint-disable-next-line no-control-regex
const printable = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');

function value(f: string, v: string): Content {
  const text = printable(shownValue(f, v));
  const link = f === 'weblinks' && /^https?:\/\/[^\s]+$/i.test(text.trim()) ? text.trim() : undefined;
  return { ...(withEmoji(text) as object), ...(link ? { link, color: '#1a6fb5' } : {}) } as Content;
}

/** Шапка карточки: название заглавными (моно на сайте), значок проверенной базы, счётчик справа. */
function cardHead(title: string, count: string, trusted = false): TableCell {
  return {
    columns: [
      { width: 'auto', text: clean(title).toUpperCase(), bold: true, color: MINT, fontSize: 9, characterSpacing: 0.8 },
      ...(trusted ? [{ width: 9, svg: SHIELD, margin: [4, 0.5, 0, 0] } as Content] : []),
      { width: '*', text: count, alignment: 'right', fontSize: 7.5, color: '#777' },
    ],
  };
}

/** Пары «атрибут — значение» в одну или две колонки (по строкам, как сетка на странице). */
function pairsTable(pairs: [Content, Content][], twoCols: boolean): Content {
  const body: Content[][] = [];
  if (!twoCols) for (const p of pairs) body.push(p);
  else for (let i = 0; i < pairs.length; i += 2) body.push([...pairs[i]!, ...(pairs[i + 1] ?? [{ text: '' }, { text: '' }])]);
  return { table: { widths: twoCols ? [92, '*', 92, '*'] : [110, '*'], body }, layout: 'ftPairs' };
}

/** Значения одной записи; найденные вторым шагом — под пунктирной чертой, с подписью «найден по …». */
function tuplePairs(t: LeakTuple, twoCols: boolean): Content {
  const own = FIELD_ORDER.flatMap((f) => (t[f] ?? []).map((v) => [label(fieldLabel(f).toUpperCase()), value(f, v)] as [Content, Content]));
  const step2 = (t.step2 ?? []).map((x) => [label(step2Label(x)), value(x.f, x.v)] as [Content, Content]);
  // Пустая таблица pdfmake не рисует (падает) — у отобранной записи может не остаться одной из частей.
  if (!step2.length || !own.length) return pairsTable(own.length ? own : step2, twoCols);
  const rule: Content = { table: { widths: ['*'], body: [[{ text: '', fontSize: 1 }]] }, layout: 'ftRule', margin: [0, 3, 0, 2] };
  return { stack: [pairsTable(own, twoCols), rule, pairsTable(step2, twoCols)] };
}

/** Держать первую строку с шапкой карточки можно, только если она заведомо короче страницы: иначе pdfmake её молча обрежет. */
const keepFirst = (rows: Content[][]) => (rowsFit(rows.slice(0, 1), ['*']) ? 1 : 0);

function leakCard(card: LeakCard, twoCols: boolean): Content {
  const tuples = card.tuples ?? [];
  const rows: Content[][] = tuples.map((t) => [tuplePairs(t, twoCols)]);
  return {
    table: {
      widths: ['*'],
      headerRows: 1,
      keepWithHeaderRows: keepFirst(rows),
      dontBreakRows: rowsFit(rows, ['*']),
      body: [[cardHead(card.leak, `${tuples.length} зап.`, card.trusted)], ...rows],
    },
    layout: 'ftCard',
    margin: [0, 0, 0, 10],
  };
}

/** Глубокий поиск: карточка на атрибут, под значением — через что найдено. */
function deepCards(rows: DeepRow[], byId: Map<number, DeepRow>): Content[] {
  const groups = new Map<string, DeepRow[]>();
  for (const r of rows) groups.set(r.prm, [...(groups.get(r.prm) ?? []), r]);
  return [...groups].map(([prm, list]) => {
    const body: Content[][] = list.map((r) => {
      const parent = r.link4_id > 0 ? byId.get(r.link4_id) : undefined;
      const via: Content[] = r.link4_id > 0
        ? [{
            columns: [
              { width: 7, svg: VIA, margin: [0, 0.5, 0, 0] },
              { width: '*', text: printable(`найдено через ${fieldLabel(r.link4)}${parent ? `  ${shownValue(parent.prm, parent.val)}` : ''}`), fontSize: 7, color: '#888' },
            ],
            columnGap: 3,
            margin: [8, 1, 0, 0],
          }]
        : [];
      return [{ stack: [value(prm, r.val), ...via] }];
    });
    return {
      table: {
        widths: ['*'], headerRows: 1, keepWithHeaderRows: keepFirst(body), dontBreakRows: rowsFit(body, ['*']),
        body: [[cardHead(fieldLabel(prm), String(list.length))], ...body],
      },
      layout: 'ftCardList',
      margin: [0, 0, 0, 10],
    };
  });
}

// ---------- Сканы документов и фотографии ----------

interface LeakImage { field: LeakImageField; id: string }
interface ImageGroup { title: string; images: LeakImage[] }

/** Ключ картинки: хранилища разные, uuid в них независимы. */
const imageKey = (x: LeakImage) => `${x.field}:${x.id}`;
const leakIds = (t: LeakTuple, f: LeakImageField) => (t[f] ?? []).map((s) => s.toLowerCase()).filter(isUuid);

/** Как на странице: картинки по записям (сначала фотографии), uuid и одинаковые файлы (sha256 скана) не повторяются. */
function imageGroups(leaks: LeakCard[], fields: LeakImageField[], meta: Map<string, ScanMeta | null>): ImageGroup[] {
  const seenId = new Set<string>();
  const seenSha = new Set<string>();
  const out: ImageGroup[] = [];
  for (const card of leaks) for (const t of card.tuples ?? []) {
    const images = fields.flatMap((field) => leakIds(t, field).map((id) => ({ field, id }))).filter((x) => {
      if (seenId.has(imageKey(x))) return false;
      seenId.add(imageKey(x));
      const sha = x.field === SCANS_FIELD ? meta.get(x.id)?.sha256 : null;
      if (sha && seenSha.has(sha)) return false;
      if (sha) seenSha.add(sha);
      return true;
    });
    if (images.length) out.push({ title: [t.names?.[0], card.leak].filter(Boolean).join(' · '), images });
  }
  return out;
}

/** Каждый элемент — по очереди из SCAN_CONCURRENCY потоков. */
async function eachLimited<T>(list: T[], fn: (x: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, list.length) }, async () => {
    while (next < list.length) await fn(list[next++]!);
  }));
}

async function imagesSection(deps: Deps, userId: string, jobId: string, leaks: LeakCard[], wanted: LeakImageField[]): Promise<Content[]> {
  const idsOf = (f: LeakImageField) => [...new Set(leaks.flatMap((c) => (c.tuples ?? []).flatMap((t) => leakIds(t, f))))];
  // Только включённые хранилища и только картинки, на которые у пользователя есть права.
  const fields: LeakImageField[] = [];
  for (const f of wanted) {
    const ids = idsOf(f);
    if (deps[f] && ids.length && (await deps.searches.permitsScans(jobId, userId, ids, f))) fields.push(f);
  }
  if (!fields.length) return [];
  const meta = new Map<string, ScanMeta | null>();
  const images = new Map<string, string>();
  const budget = new DocumentBudget();
  let failed = 0;
  const unavailable: Content[] = [];
  const scans = deps.scans;
  if (scans && fields.includes(SCANS_FIELD)) {
    try {
      await eachLimited(idsOf(SCANS_FIELD), async (id) => void meta.set(id, await scans.meta(id)));
    } catch {
      // Фотографии лежат в другом хранилище — без сканов они всё равно попадут в отчёт.
      fields.splice(fields.indexOf(SCANS_FIELD), 1);
      unavailable.push({ text: 'Сканы документов: хранилище сканов недоступно.', style: 'muted', margin: [0, 0, 0, 10] });
      if (!fields.length) return unavailable;
    }
  }
  const groups = imageGroups(leaks, fields, meta);
  const total = groups.reduce((n, g) => n + g.images.length, 0);
  const taken = groups.flatMap((g) => g.images).slice(0, ATTR_PDF_SCANS_MAX);
  const what = fields.length > 1 ? 'Фотографии и сканы документов' : fields[0] === PHOTOS_FIELD ? 'Фотографии' : 'Сканы документов';
  await eachLimited(taken, async (x) => {
    try {
      const img = await deps[x.field]!.image(x.id, {});
      if (img.status !== 'ok') {
        failed++;
        return;
      }
      const reader = img.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.length;
          if (bytes > SCAN_MAX_BYTES) throw new Error('SCAN_SIZE');
          budget.take(part.value.length);
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const buf = Buffer.concat(chunks);
      // Здесь — только формат по первым байтам; проверяет и перекодирует картинку поток вёрстки (images.ts).
      const kind = pdfImageKind(buf);
      if (buf.length > SCAN_MAX_BYTES || !kind) {
        failed++;
        return;
      }
      images.set(imageKey(x), `data:image/${kind};base64,${buf.toString('base64')}`);
    } catch {
      failed++;
    }
  });

  const out: Content[] = [];
  const cells = (list: LeakImage[]): Content[] => list.flatMap((x) => {
    const src = images.get(imageKey(x));
    if (!src) return [];
    const m = x.field === SCANS_FIELD ? meta.get(x.id) : null;
    const caption = x.field === PHOTOS_FIELD ? 'Фотография' : [scanDoctypeLabel(m?.doctype), m?.docnum].filter(Boolean).join(' ');
    return [{ stack: [{ image: src, fit: [160, 200] }, { text: clean(caption), style: 'small', margin: [0, 2, 0, 0] }], margin: [0, 0, 0, 8] } as Content];
  });
  const head: Content = { text: `${what} · ${total}`, style: 'h2', headlineLevel: 1 };
  const titled = groups.length > 1;
  for (const g of groups) {
    const list = cells(g.images);
    if (!list.length) continue;
    const rows: Content[] = [];
    for (let i = 0; i < list.length; i += 3) {
      const row = list.slice(i, i + 3);
      while (row.length < 3) row.push({ text: '' });
      rows.push({ columns: row.map((c) => ({ width: '*', stack: [c] })), columnGap: 10 });
    }
    // Ряд картинок не делится, поэтому подпись (и заголовок раздела) держатся с первым рядом явно.
    const caption: Content[] = titled ? [{ text: clean(g.title), fontSize: 8, color: '#555', margin: [0, 0, 0, 3] }] : [];
    out.push({ stack: [...(out.length ? [] : [head]), ...caption, rows[0]!], unbreakable: true }, ...rows.slice(1));
  }
  if (!out.length) out.push(head);
  const skipped = total - taken.length;
  const notes = [
    skipped > 0 ? `в отчёт входят первые ${taken.length} из ${total} изображений` : '',
    failed ? `не загружено: ${failed}` : '',
  ].filter(Boolean);
  if (notes.length) out.push({ text: `${what}: ${notes.join('; ')}.`, style: 'muted', margin: [0, 0, 0, 6] });
  out.push({ text: '', margin: [0, 0, 0, 6] });
  return [...unavailable, ...out];
}

// ---------- Отчёт ----------

export async function attrSearchPdf(deps: Deps, userId: string, job: SearchJob, req: AttrPdfRequest) {
  const p = pickAttr(job, req);
  const r = new Report(deps, userId, { ...req, id: job.id, options: { photos: true, related: false, sources: false } });
  const o = req.options;
  const title = `${sectionTitle(job)}: ${job.query}`;

  const body: Content[] = [{ text: clean(title), style: 'h1', margin: [0, 0, 0, 8] }];
  const images = p.imageFields.filter((f) => o[f]);
  if (images.length) body.push(...(await imagesSection(deps, userId, job.id, p.imageLeaks, images)));
  if (p.deep) body.push(...deepCards(p.rows, p.byId));
  else body.push(...p.leaks.map((c) => leakCard(c, o.landscape)));
  if (p.deep ? !p.rows.length : !p.leaks.length) body.push({ text: job.result ? 'Нет значений для выгрузки' : 'Ничего не найдено', style: 'muted' });

  const extra = headerRows(p, r.dateTime).map(([k, v]) => [k, { text: clean(v) }] as [string, Content]);
  return r.render(title, job.section === 'geo' ? 'geo' : 'attr', body, extra, {
    permissions: { printing: o.printing, copying: o.copying },
    landscape: o.landscape,
    watermark: clean(o.watermark) || undefined,
  });
}
