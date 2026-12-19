import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { can } from '../authz.ts';
import { config } from '../config.ts';
import type { LinkArchive } from '@ft/shared';
import { DriveError, type ByteRange, type Deps } from '../ports.ts';
import { archiveFile } from './jobs.ts';
import { DriveLinkError, openPublicDrive } from './driveLink.ts';
import { openStored } from './store.ts';

// Плеер веб-архивов WACZ на своём поддомене ([site-archive] player-url, страница apps/waczplayer/public).
// Сайт выдаёт ссылку на просмотр (siteArchive.playerLink): адрес плеера с токеном во фрагменте (#t=…). Плеер берёт
// файл по /wacz/<токен>/archive.wacz со своего же origin — на проде nginx поддомена проксирует /wacz/ сюда,
// в разработке — свой сервер плеера (player-server.ts). Cookie сайта плееру не приходят: доступ — только токен.
//   • токен подписан секретом cookie, живёт player-link-min, привязан к зрителю; права проверяются заново на каждом
//     запросе (у зрителя могли отнять доступ к досье, запись — удалить);
//   • Range обязателен: ReplayWeb читает WACZ кусками (индекс, потом нужные записи);
//   • sha256 части не проверить — проверяются appProperties файла на Диске (open), а целиком файл сверяется при
//     скачивании (/site-archive/saved/…).

export const WACZ_PATH = '/wacz';

type Target =
  /** Сохранённый на Диск архив ссылки досье (LinkArchive). */
  | { k: 's'; d: string; i: string; a: string }
  /** Файл задания, ещё лежащий в службе архивации (до сохранения на Диск). */
  | { k: 'j'; j: string };

type Payload = Target & { u: string; e: number };

const key = () => `wacz-player:${config.cookieSecret}`;
const sign = (payload: string) => createHmac('sha256', key()).update(payload).digest('base64url');

export function playerToken(userId: string, target: Target, ttlMs: number): string {
  const payload = Buffer.from(JSON.stringify({ ...target, u: userId, e: Date.now() + ttlMs })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readToken(token: string): Payload | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig || token.length > 2200) return null;
  const want = Buffer.from(sign(payload));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Payload;
    return typeof p.u === 'string' && typeof p.e === 'number' && p.e > Date.now() ? p : null;
  } catch {
    return null;
  }
}

/** Адрес плеера для просмотра: токен и адрес страницы — во фрагменте (не уходят на сервер и в журналы). */
export function playerUrl(base: string, token: string, pageUrl: string): string {
  return `${base}/#${new URLSearchParams({ t: token, url: pageUrl })}`;
}

/** Один диапазон из заголовка Range: «a-b», «a-», «-n». null — заголовка нет (весь файл), 'bad' — не выполнить. */
export function parseRange(header: string | undefined, size: number): ByteRange | null | 'bad' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2]) || size === 0) return 'bad';
  let start: number;
  let end: number;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  return start <= end && start < size ? { start, end } : 'bad';
}

function plain(reply: FastifyReply, code: number, text: string) {
  return reply.code(code).header('Content-Type', 'text/plain; charset=utf-8').header('Cache-Control', 'no-store').send(text);
}

const SAVED_TTL_MS = 10_000;
const savedSeen = new Map<string, { at: number; record: LinkArchive | undefined }>();

/** Размер и чтение файла, на который указывает токен; права и наличие проверяются здесь. */
async function resolve(deps: Deps, p: Payload): Promise<{ size: number; open: (r?: ByteRange) => Promise<NodeJS.ReadableStream> } | string> {
  if (p.k === 'j') {
    const got = archiveFile(p.u, p.j, 'wacz');
    if (!got) return 'Файлы архива уже удалены со службы';
    return { size: got.file.size, open: async (r) => got.file.open(r) };
  }
  // Плеер читает архив десятками Range-запросов подряд: права и запись об архиве проверяются не чаще раза в
  // SAVED_TTL_MS, а не полным чтением досье (с его медиа) на каждый кусок.
  const key = `${p.u}:${p.d}:${p.i}:${p.a}`;
  let hit = savedSeen.get(key);
  if (!hit || Date.now() - hit.at > SAVED_TTL_MS) {
    const d = await deps.dossiers.get(p.d).catch(() => null);
    if (!d || !can(p.u, 'read', d)) {
      savedSeen.delete(key);
      return 'Нет доступа к досье';
    }
    const item = d.items.find((i) => i.id === p.i);
    const found = item?.type === 'link' ? item.archives?.find((a) => a.id === p.a) : undefined;
    hit = { at: Date.now(), record: found };
    for (const [k, v] of savedSeen) if (Date.now() - v.at > SAVED_TTL_MS) savedSeen.delete(k);
    savedSeen.set(key, hit);
  }
  const record = hit.record;
  const file = record?.files.find((f) => f.format === 'wacz');
  if (!record || !file) return 'Архива нет';
  if (file.storeId) {
    const stored = await openStored(deps, { storeId: file.storeId, dossierId: p.d, itemId: p.i, size: file.size, sha256: file.sha256 });
    return stored ? { size: stored.size, open: async (r) => stored.open(r) } : 'Файла архива нет в хранилище сервера';
  }
  if (file.publicDriveId) {
    // Подключённый по общедоступной ссылке чужой Диск: размер сверяет openPublicDrive.
    const ref = { id: file.publicDriveId, resourceKey: file.publicDriveKey ?? null };
    return { size: file.size, open: (r) => openPublicDrive(ref, file.size, r) };
  }
  if (!deps.drive || !file.driveFileId) return 'Архива нет';
  const drive = deps.drive;
  const ref = { dossierId: p.d, itemId: p.i, fileId: file.driveFileId };
  return {
    size: file.size,
    open: async (r) => {
      const got = await drive.open(record.by, ref, r);
      if (got.size && got.size !== file.size) throw new DriveError('CHANGED', 'размер файла на Диске изменился');
      return got.body;
    },
  };
}

/** GET/HEAD /wacz/<токен>/archive.wacz — на сервере сайта (прод, через nginx поддомена) и на dev-сервере плеера. */
export function registerWaczRoute(app: FastifyInstance, deps: Deps) {
  app.get<{ Params: { token: string } }>(`${WACZ_PATH}/:token/archive.wacz`, async (req: FastifyRequest<{ Params: { token: string } }>, reply) => {
    const p = readToken(req.params.token);
    if (!p) return plain(reply, 403, 'Ссылка на просмотр устарела — откройте архив заново из досье');
    const target = await resolve(deps, p);
    if (typeof target === 'string') return plain(reply, 404, target);

    const range = parseRange(req.headers.range, target.size);
    reply
      .header('Accept-Ranges', 'bytes')
      .header('Content-Type', 'application/zip')
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'same-origin');
    if (range === 'bad') return reply.code(416).header('Content-Range', `bytes */${target.size}`).send();
    const len = range ? range.end - range.start + 1 : target.size;
    if (range) reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${target.size}`);
    reply.header('Content-Length', len);
    if (req.method === 'HEAD') return reply.send();
    try {
      return reply.send(await target.open(range ?? undefined));
    } catch (e) {
      if (e instanceof DriveError) {
        req.log.warn(`wacz: ${e.code}: ${e.message}`);
        return plain(reply, e.code === 'NOT_FOUND' ? 404 : e.code === 'CHANGED' ? 409 : 410, 'Архив недоступен на Google Диске владельца');
      }
      if (e instanceof DriveLinkError) {
        req.log.warn(`wacz: ссылка Диска: ${e.message} — ${e.detail}`);
        if (e.code === 'NOT_PUBLIC') return plain(reply, 410, 'Файл по ссылке Google Диска закрыт владельцем или удалён');
        if (e.code === 'CHANGED') return plain(reply, 409, 'Файл по ссылке Google Диска изменён — архив не совпадает с записанным');
        return plain(reply, 502, 'Google Диск не ответил — повторите позже');
      }
      throw e;
    }
  });
}
