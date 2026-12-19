import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import type { ArchiveChannelView, ArchiveFormat, WaczPdfLayout } from '@ft/shared';
import { WaczPdfRefused, type ArchiveFile, type ArchivePoll, type SiteArchiver, type WaczPdfSource } from '../../ports.ts';
import { renderPdf } from '../../pdf/render.ts';

// Имитация службы архивации ([config] site-archive = true без [site-archive] api-key): служба не нужна, страница
// никуда не открывается. Захват «идёт» ~15 секунд по этапам, файлы вымышленные: PDF с адресом страницы и WACZ с
// пустой записью. Адрес со словом fail — PDF «не получается» (проверка показа ошибки формата). Каналы выхода тоже
// вымышленные: через «недоступный» захват не получается — как у службы, когда прокси узла не отвечает.
// PDF из готового WACZ — тоже вымышленный (~4 с, файл не читается); адрес страницы со словом fail — «страницы нет в
// архиве».

const QUEUED_MS = 3000;
const DONE_MS: Record<ArchiveFormat, number> = { pdf: 8000, wacz: 13_000 };
const SEAL_MS = 15_000;

const CHANNELS: ArchiveChannelView[] = [
  { name: 'demo-exit', label: 'Демо: выходной узел', default: true, up: true },
  { name: 'demo-direct', label: 'Демо: адрес сервера', default: false, up: true },
  { name: 'demo-down', label: 'Демо: недоступный узел', default: false, up: false },
];

interface Capture {
  url: string;
  channel: string;
  formats: ArchiveFormat[];
  at: number;
  files: Partial<Record<ArchiveFormat, Promise<Buffer>>>;
}

export class DemoSiteArchiver implements SiteArchiver {
  readonly demo = true;
  private captures = new Map<string, Capture>();

  async channels(): Promise<ArchiveChannelView[]> {
    return CHANNELS.map((c) => ({ ...c }));
  }

  async start(url: string, formats: ArchiveFormat[], _signal: AbortSignal, channel: string | null): Promise<string> {
    const ref = randomUUID();
    this.captures.set(ref, { url, channel: channel ?? CHANNELS.find((c) => c.default)!.name, formats, at: Date.now(), files: {} });
    return ref;
  }

  async poll(ref: string): Promise<ArchivePoll> {
    const c = this.captures.get(ref);
    if (!c) return { stage: 'done', parts: {} };
    const t = Date.now() - c.at;
    if (t < QUEUED_MS) return { stage: 'queued', parts: {} };
    const parts: ArchivePoll['parts'] = {};
    for (const f of c.formats) {
      if (!CHANNELS.find((x) => x.name === c.channel)?.up) {
        parts[f] = { status: t < DONE_MS[f] ? 'running' : 'failed', error: t < DONE_MS[f] ? null : 'demo: net::ERR_PROXY_CONNECTION_FAILED', file: null };
      } else if (t < DONE_MS[f]) {
        parts[f] = { status: 'running', error: null, file: null };
      } else if (f === 'pdf' && /fail/i.test(c.url)) {
        parts[f] = { status: 'failed', error: 'demo: page.pdf() timed out', file: null };
      } else {
        const body = await (c.files[f] ??= f === 'pdf' ? demoPdf(c.url) : demoWacz(c.url));
        parts[f] = { status: 'ok', error: null, file: memFile(body) };
      }
    }
    return { stage: t < SEAL_MS ? 'capturing' : 'done', parts };
  }

  async remove(ref: string): Promise<void> {
    this.captures.delete(ref);
  }

  async waczPdf(wacz: WaczPdfSource, page: { url: string; ts: string | null; layout: WaczPdfLayout }, signal: AbortSignal) {
    await new Promise<void>((done, fail) => {
      const t = setTimeout(done, WACZ_PDF_MS);
      signal.addEventListener('abort', () => { clearTimeout(t); fail(signal.reason); }, { once: true });
    });
    if (/fail/i.test(page.url)) throw new WaczPdfRefused('NO_PAGE', `demo: ${page.url} is not in the archive`);
    const pdf = await renderPdf({
      title: 'Демо-PDF из WACZ',
      footerTitle: 'Демо-PDF из WACZ',
      author: 'd.s. Stalker',
      note: '',
      password: '',
      content: [
        { text: 'Демо-PDF из готового WACZ', style: 'h1' },
        { text: 'Это имитация: служба архивации не настроена ([site-archive] api-key пуст), архив не воспроизводился.', margin: [0, 6, 0, 12] },
        { text: `Страница: ${page.url}` },
        { text: `Время снимка: ${page.ts ?? 'не указано'}` },
        { text: `Вёрстка: ${page.layout === 'a4' ? 'листы A4' : 'одна страница'}; WACZ: ${wacz.size} байт` },
      ],
    });
    return { pdf, pages: 1 };
  }
}

const WACZ_PDF_MS = 4000;

const memFile = (body: Buffer): ArchiveFile => ({ size: body.length, open: (r) => Readable.from(r ? body.subarray(r.start, r.end + 1) : body) });

function demoPdf(url: string): Promise<Buffer> {
  const at = new Date().toISOString().replace('T', ' ').slice(0, 19);
  return renderPdf({
    title: 'Демо-архив страницы',
    footerTitle: 'Демо-архив страницы',
    author: 'd.s. Stalker',
    note: '',
    password: '',
    content: [
      { text: 'Демо-архив страницы', style: 'h1' },
      { text: 'Это имитация: служба архивации не настроена ([site-archive] api-key пуст), страница не открывалась.', margin: [0, 6, 0, 12] },
      { text: `Адрес: ${url}` },
      { text: `Время (UTC): ${at}` },
    ],
  });
}

/**
 * Минимальный WACZ, который открывает плеер (ReplayWeb): запись WARC с HTML-страницей, индекс CDXJ (по нему плеер
 * находит запись — без индекса архив не откроется), список страниц и datapackage.json.
 */
export async function demoWacz(url: string): Promise<Buffer> {
  const now = new Date().toISOString();
  // 20261206205126 — метка времени CDX: только цифры даты и времени (UTC).
  const ts = now.replace(/[^0-9]/g, '').slice(0, 14);
  const safe = url.replace(/[<&"]/g, '');
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Демо-архив</title></head>`
    + `<body style="font-family:sans-serif;max-width:40rem;margin:3rem auto"><h1>Демо-архив страницы</h1>`
    + `<p>Это имитация: служба архивации не настроена, страница не открывалась.</p><p>Адрес: <code>${safe}</code></p>`
    + `<p>Время (UTC): ${now}</p></body></html>`;
  const CRLF = '\r\n';
  const http = ['HTTP/1.1 200 OK', 'Content-Type: text/html; charset=utf-8', `Content-Length: ${Buffer.byteLength(html)}`, '', html].join(CRLF);
  const warc = [
    'WARC/1.1', 'WARC-Type: response', `WARC-Record-ID: <urn:uuid:${randomUUID()}>`, `WARC-Date: ${now}`, `WARC-Target-URI: ${url}`,
    'Content-Type: application/http; msgtype=response', `Content-Length: ${Buffer.byteLength(http)}`, '', http,
  ].join(CRLF) + CRLF + CRLF;
  // Запись WARC — отдельным gzip-членом, как в настоящих WACZ: плеер читает её по offset/length из индекса и распаковывает.
  const warcGz = gzipSync(Buffer.from(warc));
  const digest = `sha256:${createHash('sha256').update(html).digest('hex')}`;
  const cdx = `${surt(url)} ${ts} ${JSON.stringify({ url, mime: 'text/html', status: '200', digest, length: String(warcGz.length), offset: '0', filename: 'data.warc.gz' })}\n`;
  const pages = [
    JSON.stringify({ format: 'json-pages-1.0', id: 'pages', title: 'All Pages' }),
    JSON.stringify({ id: randomUUID(), url, ts: now, title: 'Демо-архив' }),
  ].join('\n') + '\n';
  const files: Array<[string, Buffer]> = [['archive/data.warc.gz', warcGz], ['indexes/index.cdx', Buffer.from(cdx)], ['pages/pages.jsonl', Buffer.from(pages)]];
  const resources = files.map(([path, body]) => ({
    name: path.split('/').pop(), path, hash: `sha256:${createHash('sha256').update(body).digest('hex')}`, bytes: body.length,
  }));
  const datapackage = JSON.stringify({ profile: 'data-package', wacz_version: '1.1.1', title: 'Демо-архив', created: now, software: 'd.s. Stalker (имитация)', mainPageURL: url, mainPageDate: now, resources }, null, 2);
  const zip = new ZipWriter(new Uint8ArrayWriter());
  for (const [path, body] of files) await zip.add(path, new Uint8ArrayReader(body), { level: 0 });
  await zip.add('datapackage.json', new TextReader(datapackage), { level: 0 });
  return Buffer.from(await zip.close());
}

/** Ключ SURT для индекса CDXJ: https://www.example.com/a?b → com,example)/a?b. */
function surt(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '').split('.').reverse().join(',');
    return `${host})${u.pathname.toLowerCase()}${u.search.toLowerCase()}`;
  } catch {
    return url;
  }
}
