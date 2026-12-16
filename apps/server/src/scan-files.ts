import { Readable, Transform } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isUuid, type LeakImageField } from '@ft/shared';
import { config } from './config.ts';
import { ScanStoreError, type Deps, type ImageStore } from './ports.ts';
import { sessionOf } from './trpc.ts';
import { alert } from './alerting.ts';

// Картинки сканов документов ([scanstore-api]): браузер берёт их по /scans/<jobId>/<uuid>, сервер проксирует запрос
// в scanstore со своим токеном. Только вошедшим пользователям — как и сохранённые результаты поиска, откуда
// берутся uuid (подписка не проверяется: при истёкшей сайт доступен на чтение).
// Фотографии людей ([photostore-api]) — так же, по /scans/<jobId>/photo/<uuid>: под тем же префиксом, чтобы
// обратному прокси не требовалось новое правило.
// Каждый запрос пишется в лог одной строкой «scans <uuid> → <ответ> …»: по ней видно, дошёл ли запрос
// до сервера, что ответило хранилище и сколько отдано браузеру.

export const SCANS_PATH = '/scans';

/** Почему запрос без сессии: нет cookie, подпись не сходится (сменился cookie-secret / пароль) или сессии нет в базе. */
function noSessionReason(req: FastifyRequest): string {
  const raw = req.cookies[config.sessionCookie];
  if (!raw) return `нет cookie ${config.sessionCookie}`;
  return req.unsignCookie(raw).valid ? 'сессия не найдена или не принята' : 'подпись cookie не сходится';
}

export function registerScanFiles(app: FastifyInstance, deps: Deps) {
  if (deps.scans) imageRoute(app, deps, deps.scans, 'scans', `${SCANS_PATH}/:jobId/:id`);
  if (deps.photos) imageRoute(app, deps, deps.photos, 'photos', `${SCANS_PATH}/:jobId/photo/:id`);
}

function imageRoute(app: FastifyInstance, deps: Deps, store: ImageStore, field: LeakImageField, path: string) {
  app.get<{ Params: { jobId: string; id: string } }>(path, async (req, reply) => {
    const t0 = Date.now();
    const id = req.params.id.toLowerCase();
    const log = (level: 'info' | 'warn', msg: string) => req.log[level](`${field} ${id} → ${msg} · ${Date.now() - t0} мс`);

    const { userId } = await sessionOf(deps, req);
    reply.header('Cache-Control', 'private, no-store');
    if (!userId) {
      log('warn', `401: ${noSessionReason(req)}`);
      return reply.code(401).send();
    }
    if (!isUuid(id) || !(await deps.searches.permitsScans(req.params.jobId, userId, [id], field))) {
      log('warn', '404');
      return reply.code(404).send();
    }

    let img;
    try {
      // Только ETag (sha256 скана): условный запрос по дате мог бы подтвердить чужой закэшированный ответ (ports.ts).
      img = await store.image(id, { ifNoneMatch: req.headers['if-none-match'] });
    } catch (e) {
      if (!(e instanceof ScanStoreError)) throw e;
      log('warn', `502: ${e.message}`);
      alert(field === 'photos' ? 'photostore' : 'scanstore', `Хранилище ${field === 'photos' ? 'фотографий' : 'сканов'} недоступно: ${e.message}`);
      return reply.code(502).send();
    }
    if (img.status === 'not-found') {
      log('warn', '404: хранилище не знает эту картинку');
      return reply.code(404).header('Cache-Control', 'no-store').send();
    }
    if (img.etag) reply.header('ETag', img.etag);
    if (img.status === 'not-modified') {
      log('info', '304: не изменился (ETag)');
      return reply.code(304).send();
    }
    reply.header('Content-Type', img.contentType).header('X-Content-Type-Options', 'nosniff');
    if (img.length) reply.header('Content-Length', img.length);
    if (img.lastModified) reply.header('Last-Modified', img.lastModified);

    // Сколько байт реально ушло браузеру и не оборвалась ли передача (хранилище или клиент).
    let sent = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        sent += chunk.length;
        cb(null, chunk);
      },
    });
    const body = Readable.fromWeb(img.body as ReadableStream<Uint8Array>);
    // pipe() ошибку источника не передаёт: без destroy ответ висел бы открытым до тайм-аута браузера.
    body.on('error', (e) => {
      log('warn', `200, обрыв при чтении из хранилища после ${sent} байт: ${e.message}`);
      counter.destroy(e);
    });
    counter.on('close', () => body.destroy());
    reply.raw.once('close', () => {
      const whole = reply.raw.writableFinished;
      log(whole ? 'info' : 'warn', `200 ${img.contentType}, ${sent} из ${img.length ?? '?'} байт${whole ? '' : ', передача прервана'}`);
    });
    return reply.send(body.pipe(counter));
  });
}
