import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SERVER_MEDIA_MAX_BYTES, SERVER_MEDIA_PATH } from '@ft/shared';
import { can } from './authz.ts';
import { errorLine } from './alerting.ts';
import { MediaRefused, StoreOff, openStoredMedia, storeEnabled, storeMedia } from './archive/store.ts';
import { StoreRefused, type Deps } from './ports.ts';
import { loadAccess, sessionOf } from './trpc.ts';

// Медиафайлы досье в хранилище сервера ([userstorage] store-dir) — /user-files/ (Vite и nginx его проксируют):
//  • POST /user-files/media/<досье> — тело запроса и есть файл (application/octet-stream, Content-Length обязателен).
//    Только редактор досье с действующим доступом; место — в счёт его квоты. Тип определяется по сигнатуре файла.
//    Ответ — JSON { url, size, mime } или { error: КОД } (тексты — apps/web/src/lib/errors.ts). Файл считается
//    непривязанным, пока не сохранён элемент досье с этим адресом (routers/dossiers.ts); непривязанные через час
//    убираются.
//  • GET /user-files/media/<досье>/<файл> — любому, кто может читать досье. Файл неизменяем: ETag = sha256, кэш в
//    браузере без срока (private). Тип — тот, что определён при загрузке; ответ помечен CSP sandbox: открытый
//    отдельной вкладкой файл не исполняет скриптов на origin сайта.

/**
 * Отказ в загрузке. Тело запроса сначала дочитывается (и выбрасывается): ответ, отправленный, пока браузер ещё шлёт
 * файл, обрывает соединение, и вместо причины отказа страница видит сетевую ошибку. Тело больше допустимого не
 * читается — соединение закрывается.
 */
async function fail(req: FastifyRequest, reply: FastifyReply, status: number, error: string) {
  const body = req.raw;
  if (!body.complete && !body.destroyed) {
    if (Number(req.headers['content-length']) <= SERVER_MEDIA_MAX_BYTES) {
      await new Promise<void>((done) => {
        body.once('end', done).once('error', () => done()).once('close', done);
        body.resume();
      });
    } else {
      reply.header('Connection', 'close');
    }
  }
  return reply.code(status).header('Cache-Control', 'no-store').send({ error });
}

export function registerUserFiles(app: FastifyInstance, deps: Deps) {
  void app.register(async (scope) => {
    // Тело загрузки не разбирается и не копится в памяти: обработчик получает поток запроса.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    scope.post<{ Params: { dossierId: string } }>(`${SERVER_MEDIA_PATH}/:dossierId`, async (req, reply) => {
      const { userId } = await sessionOf(deps, req);
      if (!userId) return fail(req, reply, 401, 'NO_SESSION');
      const user = await deps.users.get(userId);
      if (!user) return fail(req, reply, 401, 'NO_SESSION');
      if (!(await loadAccess(deps, user.tgId)).active) return fail(req, reply, 403, 'SUBSCRIPTION_INACTIVE');
      if (!storeEnabled()) return fail(req, reply, 403, 'STORE_OFF');
      const [head] = await deps.dossiers.heads([req.params.dossierId]);
      if (!head || !can(userId, 'read', head)) return fail(req, reply, 404, 'NOT_FOUND');
      if (!can(userId, 'edit', head)) return fail(req, reply, 403, 'NO_RIGHTS');

      const declared = Number(req.headers['content-length']);
      if (!Number.isInteger(declared) || declared <= 0 || declared > SERVER_MEDIA_MAX_BYTES) return fail(req, reply, 413, 'MEDIA_SIZE');
      // Клиент оборвал загрузку — приём останавливается, временный файл убирается.
      const ctrl = new AbortController();
      req.raw.once('close', () => {
        if (!req.raw.complete) ctrl.abort();
      });
      try {
        const saved = await storeMedia(deps, userId, { dossierId: head.id }, req.body as Readable, declared, ctrl.signal);
        req.log.info(`user-files: медиафайл ${saved.id} досье ${head.id} — ${saved.size} байт, ${saved.mime}`);
        return reply.header('Cache-Control', 'no-store').send({ url: saved.url, size: saved.size, mime: saved.mime });
      } catch (e) {
        if (e instanceof StoreRefused || e instanceof StoreOff) return fail(req, reply, 403, e.message);
        if (e instanceof MediaRefused) return fail(req, reply, e.code === 'SIZE' ? 413 : 415, e.message);
        if (ctrl.signal.aborted) return reply.code(499).send();
        req.log.warn(`user-files: загрузка в досье ${head.id} не удалась: ${errorLine(e)}`);
        return fail(req, reply, 500, 'STORE_FAILED');
      }
    });
  });

  app.get<{ Params: { dossierId: string; fileId: string } }>(`${SERVER_MEDIA_PATH}/:dossierId/:fileId`, async (req, reply) => {
    const { userId } = await sessionOf(deps, req);
    if (!userId) return reply.code(401).send();
    const [head] = await deps.dossiers.heads([req.params.dossierId]);
    if (!head || !can(userId, 'read', head)) return reply.code(404).send();
    const got = await openStoredMedia(deps, head.id, req.params.fileId);
    if (!got) return reply.code(404).send();

    const etag = `"${got.file.sha256}"`;
    reply
      .header('ETag', etag)
      // Только этому пользователю: права на досье у другого могут быть иными.
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('Content-Disposition', 'inline');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.header('Content-Type', got.mime).header('Content-Length', got.file.size).send(got.open());
  });
}
