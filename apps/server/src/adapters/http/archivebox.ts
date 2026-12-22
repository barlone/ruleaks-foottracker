import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import type { AppConfig } from '@ft/config';
import { ARCHIVE_CHANNEL_NAME, WACZ_PDF_MAX_BYTES, type ArchiveChannelView, type ArchiveFormat, type ArchivePartStatus, type WaczPdfLayout } from '@ft/shared';
import { SiteArchiveError, WaczPdfRefused, type ArchiveFile, type ArchivePoll, type SiteArchiver, type WaczPdfSource } from '../../ports.ts';

// Клиент службы RuLeaks.ArchiveBox (форк ArchiveBox, D:\PyProjs\RuLeaksArchiveBox; контракт — его
// docs/ARCHITECTURE.md §4.1). Служба в том же LXC и слушает только 127.0.0.1:
//  • GET ruleaks/channels — каналы выхода (выходные узлы, через которые браузер службы открывает страницу);
//  • POST cli/add — поставить захват (channel — имя канала), ответ result.crawl_id (по нему всё остальное);
//  • GET core/snapshots?crawl_id=…&with_archiveresults=true — снимок, его status (sealed = готово) и результаты
//    плагинов с output_files; output_dir — абсолютный путь папки снимка на диске;
//  • DELETE crawls/crawl/{crawl_id} — удалить захват целиком (снимок, файлы, логи), 404 — уже удалён;
//  • POST ruleaks/wacz-pdf?url=&ts=&layout= — PDF страницы готового WACZ (его §4.2): тело — сам WACZ, ответ — PDF или
//    JSON {code, detail}.
// Файлы читаются прямо с диска (Следопыт в группе на чтение data/archive службы), не через HTTP.

type Cfg = AppConfig['siteArchive'];

/** Плагин службы, который даёт формат. */
const PLUGIN: Record<ArchiveFormat, string> = { pdf: 'pdf', wacz: 'archivewebpage' };
const EXT: Record<ArchiveFormat, string> = { pdf: '.pdf', wacz: '.wacz' };
/** Браузер и помощники страницы: закрыть баннеры cookie и всплывающие окна, убрать рекламу и трекеры. */
const BASE_PLUGINS = ['chrome', 'modalcloser', 'istilldontcareaboutcookies', 'ublock'];

const FINAL = new Set(['succeeded', 'failed', 'skipped', 'noresults']);

/**
 * Сроки печати WACZ (тесты укорачивают). Файл читается с Диска или из папки воркера и может идти долго, поэтому чтение
 * и сама служба считаются порознь: sourceIdleMs — пауза источника между кусками (больше собственных сроков Диска и
 * воркера — 60 с, их ошибка точнее), uploadMs — всё чтение, serviceMs — служба не берёт очередной кусок или не отвечает
 * после загрузки (её очередь ≤ 30 с и печать ≤ 120 с; у fetch свой предел ожидания заголовков — 5 минут).
 */
export const WACZ_PDF_LIMITS = { sourceIdleMs: 90_000, uploadMs: 60 * 60_000, serviceMs: 4 * 60_000 };
/** Отказы службы печати WACZ → коды сайта. */
const WACZ_PDF_CODES: Record<string, WaczPdfRefused['code']> = {
  PAGE_NOT_IN_ARCHIVE: 'NO_PAGE', WACZ_UNREADABLE: 'UNREADABLE', TOO_BIG: 'TOO_BIG', BUSY: 'BUSY', TIMEOUT: 'TIMEOUT',
};

interface AbResult {
  plugin: string;
  status: string;
  output_str?: string;
  output_files?: Record<string, { root_relative?: boolean; size?: number }> | null;
}
interface AbSnapshot {
  status: string;
  output_dir: string;
  archiveresults?: AbResult[];
}

export class HttpSiteArchiver implements SiteArchiver {
  readonly demo = false;

  constructor(private cfg: Cfg) {}

  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs);
    try {
      return await fetch(`${this.cfg.apiUrl}/api/v1/${path}`, {
        method,
        headers: { 'X-ArchiveBox-API-Key': this.cfg.apiKey, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'manual',
      });
    } catch (e) {
      const err = e as Error;
      if (signal?.aborted) throw err;
      throw new SiteArchiveError(err.name === 'TimeoutError' ? 'TIMEOUT' : 'NET', `${method} ${path}: ${err.message}`);
    }
  }

  private async json<T>(res: Response, what: string): Promise<T> {
    if (res.status === 401 || res.status === 403) throw new SiteArchiveError('AUTH', `${what}: ${res.status} — служба не приняла [site-archive] api-key`);
    if (!res.ok) {
      const detail = await res.text().then((s) => s.slice(0, 300), () => '');
      throw new SiteArchiveError('HTTP', `${what}: ${res.status} ${detail}`);
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new SiteArchiveError('PARSE', `${what}: ответ не JSON`);
    }
  }

  async channels(signal: AbortSignal): Promise<ArchiveChannelView[]> {
    const res = await this.call('GET', 'ruleaks/channels', null, signal);
    // Служба без каналов выхода (до их появления в форке) — каналов нет.
    if (res.status === 404) {
      await res.body?.cancel();
      return [];
    }
    const list = await this.json<unknown>(res, 'ruleaks/channels');
    if (!Array.isArray(list)) throw new SiteArchiveError('PARSE', 'ruleaks/channels: не список');
    return list.flatMap((c: Partial<ArchiveChannelView>) =>
      typeof c?.name === 'string' && ARCHIVE_CHANNEL_NAME.test(c.name)
        ? [{ name: c.name, label: typeof c.label === 'string' && c.label ? c.label.slice(0, 128) : c.name, default: c.default === true, up: c.up === true }]
        : []);
  }

  async start(url: string, formats: ArchiveFormat[], signal: AbortSignal, channel: string | null): Promise<string> {
    const plugins = [...BASE_PLUGINS, ...formats.map((f) => PLUGIN[f])].join(',');
    const res = await this.call('POST', 'cli/add', {
      urls: [url], plugins, depth: 0, parser: 'url_list', only_new: false, persona: 'Default', snapshot_max_size: 0, crawl_timeout: 0,
      ...(channel ? { channel } : {}),
    }, signal);
    const b = await this.json<{ success?: boolean; errors?: string[]; result?: { crawl_id?: unknown } }>(res, 'cli/add');
    const crawlId = b.result?.crawl_id;
    if (!b.success || typeof crawlId !== 'string' || !crawlId) {
      throw new SiteArchiveError('PARSE', `cli/add: нет crawl_id${b.errors?.length ? ` (${b.errors.join('; ').slice(0, 300)})` : ''}`);
    }
    return crawlId;
  }

  async poll(ref: string, signal: AbortSignal): Promise<ArchivePoll> {
    const res = await this.call('GET', `core/snapshots?crawl_id=${encodeURIComponent(ref)}&with_archiveresults=true`, null, signal);
    const b = await this.json<{ items?: AbSnapshot[] }>(res, 'core/snapshots');
    const snap = b.items?.[0];
    // Снимка ещё нет: служба не взяла crawl в работу.
    if (!snap) return { stage: 'queued', parts: {} };
    if (typeof snap.output_dir !== 'string' || !isAbsolute(snap.output_dir)) throw new SiteArchiveError('PARSE', 'core/snapshots: нет output_dir');
    const sealed = snap.status === 'sealed';
    const parts: ArchivePoll['parts'] = {};
    for (const f of Object.keys(PLUGIN) as ArchiveFormat[]) {
      const results = (snap.archiveresults ?? []).filter((r) => r.plugin === PLUGIN[f]);
      parts[f] = await part(f, results, snap.output_dir, sealed);
    }
    return { stage: sealed ? 'done' : snap.status === 'queued' ? 'queued' : 'capturing', parts };
  }

  async waczPdf(wacz: WaczPdfSource, page: { url: string; ts: string | null; layout: WaczPdfLayout }, signal: AbortSignal) {
    const q = new URLSearchParams({ url: page.url, layout: page.layout, ...(page.ts ? { ts: page.ts } : {}) });
    const path = `ruleaks/wacz-pdf?${q}`;
    const source = await wacz.open();
    // Сорвалось чтение самого файла (удалён из хранилища, отказ Диска) — это не недоступность службы.
    let broken: Error | null = null;
    source.once('error', (e: Error) => { broken = e; });
    const destroySource = () => (source as Partial<Readable>).destroy?.();
    const late = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let over = false;
    const wait = (ms: number, error: () => Error) => {
      clearTimeout(timer);
      if (over) return;
      timer = setTimeout(() => late.abort(error()), ms);
    };
    const slowSource = () => new WaczPdfRefused('SOURCE', 'ruleaks/wacz-pdf: файл WACZ читается слишком долго');
    const slowService = () => new SiteArchiveError('TIMEOUT', 'POST ruleaks/wacz-pdf: служба не ответила вовремя');
    const started = Date.now();
    const metered = async function* () {
      const it = (source as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
      for (;;) {
        wait(Math.min(WACZ_PDF_LIMITS.sourceIdleMs, Math.max(0, started + WACZ_PDF_LIMITS.uploadMs - Date.now())), slowSource);
        const chunk = await it.next();
        wait(WACZ_PDF_LIMITS.serviceMs, slowService);
        if (chunk.done) return;
        yield chunk.value;
      }
    };
    const body = Readable.toWeb(Readable.from(metered())) as ReadableStream<Uint8Array>;
    const failed = (e: unknown, what: string) => {
      const err = e as Error;
      if (signal.aborted) return err;
      if (late.signal.aborted) return late.signal.reason as Error;
      if (broken) {
        // Свои ошибки источников (файла нет, Диск отказал, воркер ушёл) говорят сами за себя; сетевой обрыв — нет.
        return broken.name === 'TimeoutError' || broken instanceof TypeError ? new WaczPdfRefused('SOURCE', `${what}: чтение WACZ оборвалось (${broken.message})`) : broken;
      }
      return new SiteArchiveError('NET', `${what}: ${err.message}`);
    };
    // До первого чтения тела идёт соединение со службой.
    wait(WACZ_PDF_LIMITS.serviceMs, slowService);
    try {
      return await this.printed(await this.postWacz(path, wacz.size, body, AbortSignal.any([signal, late.signal]), failed), failed);
    } finally {
      over = true;
      clearTimeout(timer);
      // Служба не дочитала тело (отказ по размеру, старая версия), не ответила или печать отменена: поток файла больше
      // никто не закроет — остался бы открытый файл хранилища или соединение с Диском.
      destroySource();
    }
  }

  private async postWacz(path: string, size: number, body: ReadableStream<Uint8Array>, signal: AbortSignal, failed: (e: unknown, what: string) => Error): Promise<Response> {
    try {
      return await fetch(`${this.cfg.apiUrl}/api/v1/${path}`, {
        method: 'POST',
        headers: { 'X-ArchiveBox-API-Key': this.cfg.apiKey, 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
        body,
        duplex: 'half',
        signal,
        redirect: 'manual',
      } as RequestInit & { duplex: 'half' });
    } catch (e) {
      throw failed(e, 'POST ruleaks/wacz-pdf');
    }
  }

  /** Ответ службы печати → PDF или отказ. */
  private async printed(res: Response, failed: (e: unknown, what: string) => Error): Promise<{ pdf: Buffer; pages: number }> {
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new SiteArchiveError('AUTH', `ruleaks/wacz-pdf: ${res.status} — служба не приняла [site-archive] api-key`);
    }
    // Служба без этой функции (форк до неё).
    if (res.status === 404 || res.status === 405) {
      await res.body?.cancel();
      throw new WaczPdfRefused('UNSUPPORTED', `ruleaks/wacz-pdf: ${res.status} — служба архивации старше печати WACZ`);
    }
    if (!res.ok) {
      const text = await res.text().then((t) => t.slice(0, 2000), () => '');
      let code = '';
      let detail = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { code?: unknown; detail?: unknown };
        if (typeof j.code === 'string') code = j.code;
        if (typeof j.detail === 'string') detail = j.detail.slice(0, 300);
      } catch {
        // не JSON — прокси или сбой самой службы
      }
      // Служба может повторить в detail адрес страницы (ссылка из досье) — в журнал он не идёт.
      throw new WaczPdfRefused(WACZ_PDF_CODES[code] ?? 'FAILED', `ruleaks/wacz-pdf: ${res.status} ${code} ${detail.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<адрес>')}`.trim());
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > WACZ_PDF_MAX_BYTES) {
      await res.body?.cancel();
      throw new WaczPdfRefused('FAILED', `ruleaks/wacz-pdf: PDF ${declared} байт — больше ${WACZ_PDF_MAX_BYTES}`);
    }
    // Без Content-Length (chunked) размер заранее не известен — предел считается по ходу чтения.
    const chunks: Buffer[] = [];
    let got = 0;
    try {
      for await (const chunk of res.body ?? []) {
        got += chunk.byteLength;
        if (got > WACZ_PDF_MAX_BYTES) throw new WaczPdfRefused('FAILED', `ruleaks/wacz-pdf: PDF больше ${WACZ_PDF_MAX_BYTES} байт`);
        chunks.push(Buffer.from(chunk));
      }
    } catch (e) {
      throw e instanceof WaczPdfRefused ? e : failed(e, 'ruleaks/wacz-pdf: ответ');
    }
    const pdf = Buffer.concat(chunks);
    if (pdf.length > WACZ_PDF_MAX_BYTES || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new WaczPdfRefused('FAILED', `ruleaks/wacz-pdf: ответ не PDF (${pdf.length} байт)`);
    }
    return { pdf, pages: Math.max(0, Number(res.headers.get('x-pages')) || 0) };
  }

  async remove(ref: string): Promise<void> {
    const res = await this.call('DELETE', `crawls/crawl/${encodeURIComponent(ref)}`, null);
    if (res.status === 404) {
      await res.body?.cancel();
      return;
    }
    await this.json(res, 'crawls/crawl DELETE');
  }
}

/**
 * Итог формата по результатам его плагина. У archivewebpage два хука: start заканчивается сразу (noresults), stop
 * появляется в конце — до запечатывания снимка «нет файла» значит «ещё снимается», а не «не получился».
 */
async function part(f: ArchiveFormat, results: AbResult[], dir: string, sealed: boolean) {
  const failed = results.find((r) => r.status === 'failed');
  const allFinal = results.length > 0 && results.every((r) => FINAL.has(r.status));
  let file: ArchiveFile | null = null;
  if (allFinal || sealed) file = await findFile(f, results, dir);
  let status: ArchivePartStatus;
  let error: string | null = null;
  if (file) status = 'ok';
  else if (failed) {
    status = 'failed';
    error = failed.output_str?.trim().slice(0, 300) || null;
  } else if (sealed) {
    status = results.length && results.every((r) => r.status === 'skipped') ? 'skipped' : 'failed';
    if (status === 'failed') error = results.length ? 'no output file' : 'plugin did not run';
  } else status = results.some((r) => r.status !== 'queued') ? 'running' : 'pending';
  return { status, error, file };
}

/** Путь файла как ArchiveResult._resolve_output_file_path службы; ключи с «..» и абсолютные отбрасываются. */
async function findFile(f: ArchiveFormat, results: AbResult[], dir: string): Promise<ArchiveFile | null> {
  const root = resolve(dir);
  for (const r of results) {
    for (const [key, meta] of Object.entries(r.output_files ?? {})) {
      if (!key.toLowerCase().endsWith(EXT[f]) || isAbsolute(key) || key.split(/[\\/]/).includes('..')) continue;
      const path = resolve(meta?.root_relative || key.startsWith(`${r.plugin}/`) ? join(root, key) : join(root, r.plugin, key));
      const rel = relative(root, path);
      if (rel.startsWith('..') || isAbsolute(rel)) continue;
      const st = await stat(path).catch(() => null);
      if (!st?.isFile()) continue;
      return { size: st.size, open: (r) => createReadStream(path, r ? { start: r.start, end: r.end } : undefined) };
    }
  }
  return null;
}
