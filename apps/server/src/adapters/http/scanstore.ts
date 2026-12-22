import type { AppConfig } from '@ft/config';
import { ScanStoreError, type ImageStore, type PhotoStore, type ScanImage, type ScanMeta, type ScanStore } from '../../ports.ts';

// Клиент scanstore-api-gate (D:\GoProjs\scanstore-api-gate, описание API — его README.md):
//  • Authorization: Bearer <api_token> — один токен сайта, в браузер не уходит;
//  • GET /scans/{id} — JPEG (ETag = sha256, If-None-Match / If-Modified-Since), GET /scans/{id}/meta — колонки скана
//    и metainfo (OCR-текст), ошибки — {"detail": "..."}: 404 — нет скана, 422 — id не uuid, 401 — токен не принят.
// photostore-api-gate (D:\GoProjs\photostore-api-gate) сделан на его основе: то же самое по адресу /photos/{id}.
// Сканы неизменяемы (перезаписи и удаления нет), поэтому метаданные кэшируются без срока.

type Cfg = AppConfig['scanstore'];

const META_CACHE_MAX = 5000;

/** Общее у двух хранилищ; what — как хранилище назвать в ошибке, root — путь картинок, section — секция конфига. */
class HttpImageStore implements ImageStore {
  constructor(private cfg: Cfg, private what: string, private root: string, private section: string) {}

  protected async get(path: string, headers: Record<string, string> = {}, signal = AbortSignal.timeout(this.cfg.timeoutMs)): Promise<Response> {
    try {
      return await fetch(this.cfg.url + path, {
        headers: { Authorization: `Bearer ${this.cfg.token}`, ...headers },
        signal,
        // Go ServeMux отвечает редиректом на «неправильный» путь — это ошибка, а не другой ресурс.
        redirect: 'manual',
      });
    } catch (e) {
      const err = e as Error;
      throw new ScanStoreError(err.name === 'TimeoutError' ? `${this.what} не ответило вовремя` : `${this.what} недоступно: ${err.message}`);
    }
  }

  protected async fail(res: Response): Promise<never> {
    const detail = await res.json().then((b: { detail?: unknown }) => b?.detail, () => null);
    if (res.status === 401) throw new ScanStoreError(`${this.what} не приняло токен ([${this.section}] token)`);
    throw new ScanStoreError(`${this.what} ответило ${res.status}${detail ? `: ${String(detail)}` : ''}`);
  }

  async image(id: string, cond: { ifNoneMatch?: string }): Promise<ScanImage> {
    const headers: Record<string, string> = { Accept: 'image/jpeg' };
    if (cond.ifNoneMatch) headers['If-None-Match'] = cond.ifNoneMatch;
    // Срок — на ответ хранилища и на каждый следующий кусок картинки, а не на всю передачу: большой скан по
    // медленной связи качается дольше.
    const ctrl = new AbortController();
    const wait = () => setTimeout(() => ctrl.abort(new DOMException(`${this.what} молчит`, 'TimeoutError')), this.cfg.timeoutMs);
    const timer = wait();
    let res: Response;
    try {
      res = await this.get(`${this.root}/${id}`, headers, ctrl.signal);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 304) return { status: 'not-modified', etag: res.headers.get('etag') };
    if (res.status === 404 || res.status === 422) {
      await res.body?.cancel();
      return { status: 'not-found' };
    }
    if (!res.ok || !res.body) {
      const t = wait();
      return this.fail(res).finally(() => clearTimeout(t));
    }
    const reader = res.body.getReader();
    return {
      status: 'ok',
      // Таймер идёт, только пока ждём хранилище: медленный читатель передачу не обрывает.
      body: new ReadableStream<Uint8Array>({
        async pull(c) {
          const t = wait();
          try {
            const { done, value } = await reader.read();
            if (done) c.close();
            else c.enqueue(value);
          } finally {
            clearTimeout(t);
          }
        },
        cancel: (why) => reader.cancel(why),
      }, { highWaterMark: 0 }),
      contentType: res.headers.get('content-type') ?? 'image/jpeg',
      length: res.headers.get('content-length'),
      etag: res.headers.get('etag'),
      lastModified: res.headers.get('last-modified'),
    };
  }
}

/** Фотографии людей ([photostore-api]). */
export class HttpPhotoStore extends HttpImageStore implements PhotoStore {
  constructor(cfg: AppConfig['photostore']) {
    super(cfg, 'хранилище фотографий', '/photos', 'photostore-api');
  }
}

/** Сканы документов ([scanstore-api]). */
export class HttpScanStore extends HttpImageStore implements ScanStore {
  private metaCache = new Map<string, ScanMeta | null>();
  /** Запрос метаданных в полёте — одинаковые id из параллельных запросов не дублируются. */
  private inflight = new Map<string, Promise<ScanMeta | null>>();

  constructor(cfg: Cfg) {
    super(cfg, 'хранилище сканов', '/scans', 'scanstore-api');
  }

  async meta(id: string): Promise<ScanMeta | null> {
    if (this.metaCache.has(id)) return this.metaCache.get(id)!;
    let p = this.inflight.get(id);
    if (!p) {
      p = this.loadMeta(id).finally(() => this.inflight.delete(id));
      this.inflight.set(id, p);
    }
    return p;
  }

  private async loadMeta(id: string): Promise<ScanMeta | null> {
    const res = await this.get(`/scans/${id}/meta`, { Accept: 'application/json' });
    if (res.status === 404 || res.status === 422) {
      await res.body?.cancel();
      // «Нет скана» не кэшируется: его могли ещё не догрузить в хранилище.
      return null;
    }
    if (!res.ok) return this.fail(res);
    const b = (await res.json()) as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === 'string' && v ? v : null);
    const meta: ScanMeta = {
      id,
      doctype: s(b.doctype) ?? 'unknown',
      docnum: s(b.docnum),
      personName: s(b.person_name),
      personBday: s(b.person_bday),
      sha256: s(b.sha256),
      width: Number(b.width) || 0,
      height: Number(b.height) || 0,
    };
    if (this.metaCache.size >= META_CACHE_MAX) this.metaCache.delete(this.metaCache.keys().next().value!);
    this.metaCache.set(id, meta);
    return meta;
  }
}
