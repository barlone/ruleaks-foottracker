import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadable } from 'node:stream/web';
import type { ByteRange } from '../ports.ts';

// Чужой файл Google Диска, открытый «всем, у кого есть ссылка», — подключённый готовый WACZ (LinkArchive.storage =
// 'drive-link'). Сервер читает его без входа в Google: drive.usercontent.google.com/download?id=…&confirm=t (confirm —
// без страницы «файл слишком велик для проверки на вирусы»). Ходит только на хосты Google: переадресации разбираются
// вручную и допускаются лишь на *.google.com / *.googleusercontent.com по https. Файл, закрытый от чужих, Google
// отдаёт страницей входа или HTML — это NOT_PUBLIC.
// Range: плеер читает WACZ кусками. Если Google вернул весь файл вместо части (200 вместо 206), нужная часть
// вырезается из потока.

/** Отказ: BAD — не ссылка на файл Диска; NOT_PUBLIC — файл не открыт по ссылке (или удалён); TOO_LARGE — больше
 * предела; CHANGED — размер не тот, что записан; FAILED — Google не ответил как надо. */
export class DriveLinkError extends Error {
  constructor(public readonly code: 'BAD' | 'NOT_PUBLIC' | 'TOO_LARGE' | 'CHANGED' | 'FAILED', detail: string) {
    super(`DRIVE_LINK_${code}`);
    this.detail = detail;
  }
  readonly detail: string;
}

export interface PublicDriveRef {
  id: string;
  resourceKey: string | null;
}

let base = 'https://drive.usercontent.google.com';
/** Только для тестов: свой сервер вместо Google (http на loopback допускается только здесь). */
export function setPublicDriveBase(url: string) {
  base = url.replace(/\/+$/, '');
}

/** Сколько ждать заголовков ответа (каждого из переходов вместе) и сколько — очередного куска тела. */
let TIMEOUT_MS = 60_000;
/** Только для тестов: короткий срок ожидания. */
export function setPublicDriveTimeout(ms: number) {
  TIMEOUT_MS = ms;
}
const MAX_REDIRECTS = 5;

/**
 * Тело ответа потоком. Срок — на ожидание очередного куска от Google, а не на весь файл: гигабайт качается минуты, а
 * читатель досье может забирать его ещё медленнее (пока он не просит данных, таймер не идёт). Молчание дольше срока
 * или закрытие потока обрывают соединение.
 */
function bodyOf(res: Response, ctrl: AbortController, signal?: AbortSignal): Readable {
  const reader = (res.body as WebReadable<Uint8Array>).getReader();
  return new Readable({
    read() {
      const timer = setTimeout(() => ctrl.abort(new DriveLinkError('FAILED', 'Google перестал отдавать файл')), TIMEOUT_MS);
      reader.read().then(({ done, value }) => {
        clearTimeout(timer);
        this.push(done ? null : Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }, (e: unknown) => {
        clearTimeout(timer);
        const why = ctrl.signal.reason;
        this.destroy(signal?.aborted ? (e as Error) : why instanceof DriveLinkError ? why : new DriveLinkError('FAILED', `обрыв: ${(e as Error).message}`));
      });
    },
    destroy(err, cb) {
      ctrl.abort();
      reader.cancel().catch(() => undefined);
      cb(err);
    },
  });
}

function allowedHop(u: URL): boolean {
  if (u.origin === new URL(base).origin) return true;
  return u.protocol === 'https:' && /(^|\.)(google\.com|googleusercontent\.com)$/i.test(u.hostname);
}

/** Ответ Google с телом файла: total — полный размер файла (из Content-Range или Content-Length), partial — 206. */
async function request(ref: PublicDriveRef, range: ByteRange | null, signal?: AbortSignal): Promise<{ body: Readable; total: number | null; partial: boolean }> {
  const url = new URL(`${base}/download`);
  url.searchParams.set('id', ref.id);
  if (ref.resourceKey) url.searchParams.set('resourcekey', ref.resourceKey);
  url.searchParams.set('export', 'download');
  url.searchParams.set('confirm', 't');
  // Свой контроллер, а не AbortSignal.timeout: тот действовал бы и на чтение тела — файл, который качается дольше
  // срока, обрывался бы посередине.
  const ctrl = new AbortController();
  const sig = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  const timer = setTimeout(() => ctrl.abort(new DOMException('Google не ответил в срок', 'TimeoutError')), TIMEOUT_MS);
  try {
    return await headers(url, range, sig, signal, ctrl);
  } finally {
    clearTimeout(timer);
  }
}

async function headers(
  from: URL, range: ByteRange | null, sig: AbortSignal, signal: AbortSignal | undefined, ctrl: AbortController,
): Promise<{ body: Readable; total: number | null; partial: boolean }> {
  let url = from;
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: 'manual', signal: sig,
        headers: { ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}), 'User-Agent': 'Mozilla/5.0 (compatible; dsStalker)' },
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DriveLinkError('FAILED', `${url.host}: ${(e as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const next = res.headers.get('location');
      if (!next || hop >= MAX_REDIRECTS) throw new DriveLinkError('FAILED', 'переадресация без конца');
      const to = new URL(next, url);
      // Вход в Google — файл не открыт по ссылке.
      if (/^accounts\.google\.com$/i.test(to.hostname)) throw new DriveLinkError('NOT_PUBLIC', 'Google просит войти');
      if (!allowedHop(to)) throw new DriveLinkError('FAILED', `переадресация на ${to.host}`);
      url = to;
      continue;
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      await res.body?.cancel();
      throw new DriveLinkError('NOT_PUBLIC', `HTTP ${res.status}`);
    }
    if (res.status === 416) {
      await res.body?.cancel();
      throw new DriveLinkError('CHANGED', 'диапазон вне файла');
    }
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel();
      throw new DriveLinkError('FAILED', `HTTP ${res.status}`);
    }
    // HTML вместо файла: страница входа, «нет доступа», превышен лимит скачиваний.
    if (/text\/html/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel();
      throw new DriveLinkError('NOT_PUBLIC', 'Google ответил страницей, а не файлом');
    }
    const partial = res.status === 206;
    const cr = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '');
    const len = Number(res.headers.get('content-length'));
    const total = cr ? Number(cr[1]) : !partial && Number.isFinite(len) && len > 0 ? len : null;
    return { body: bodyOf(res, ctrl, signal), total, partial };
  }
}

/**
 * Вырезать из потока всего файла байты start…end (Google не принял Range). Дойдя до end, источник закрывается —
 * иначе сервер докачивал бы файл целиком ради каждого куска.
 */
async function* slice(body: Readable, start: number, end: number) {
  let pos = 0;
  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      const from = Math.max(0, start - pos);
      const to = Math.min(chunk.length, end + 1 - pos);
      pos += chunk.length;
      if (to > from) yield chunk.subarray(from, to);
      if (pos > end) return;
    }
  } finally {
    body.destroy();
  }
}

/**
 * Поток файла (или его части) для отдачи читателю досье: размер сверяется с записанным — файл подменили или удалили
 * у владельца → CHANGED / NOT_PUBLIC.
 */
export async function openPublicDrive(ref: PublicDriveRef, size: number, range?: ByteRange): Promise<NodeJS.ReadableStream> {
  const { body, total, partial } = await request(ref, range ?? null);
  if (total !== null && total !== size) {
    body.destroy();
    throw new DriveLinkError('CHANGED', `размер ${total}, а записан ${size}`);
  }
  return !range || partial ? body : Readable.from(slice(body, range.start, range.end));
}

/**
 * Скачать файл целиком во временный path для проверки и подсчёта sha256 (подключение по ссылке). Больше maxBytes —
 * TOO_LARGE (обрывается сразу, по заявленному размеру или по ходу). onBytes — для шкалы.
 */
export async function downloadPublicDrive(
  ref: PublicDriveRef, path: string, maxBytes: number, signal: AbortSignal, onBytes: (done: number, total: number | null) => void,
): Promise<{ size: number; sha256: string }> {
  const { body, total } = await request(ref, null, signal);
  if (total !== null && total > maxBytes) {
    body.destroy();
    throw new DriveLinkError('TOO_LARGE', `${total} байт`);
  }
  const hash = createHash('sha256');
  let bytes = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      hash.update(chunk);
      onBytes(bytes, total);
      cb(bytes > maxBytes ? new DriveLinkError('TOO_LARGE', 'файл больше предела') : null, chunk);
    },
  });
  await pipeline(body, count, createWriteStream(path, { flags: 'wx' }), { signal });
  if (total !== null && bytes !== total) throw new DriveLinkError('FAILED', 'файл скачан не полностью');
  return { size: bytes, sha256: hash.digest('hex') };
}
