import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { GUEST_MEDIA_PATH, GuestCode, PUBLIC_MEDIA_PATH, PublicToken, SERVER_MEDIA_MAX_BYTES, SERVER_MEDIA_PATH, WACZ_ATTACH_MAX_BYTES, WACZ_UPLOAD_PATH } from '@ft/shared';
import { can } from './authz.ts';
import { errorLine } from './alerting.ts';
import { attachErrorCode, attachUploadedWacz, checkAttachPlace } from './archive/attach.ts';
import { SaveFailed } from './archive/save.ts';
import { MediaRefused, StoreOff, openStoredMedia, storeEnabled, storeMedia, storeView } from './archive/store.ts';
import { WaczRefused } from './archive/wacz.ts';
import { StoreRefused, type Deps } from './ports.ts';
import { guestAccess, guestObject } from './guest/access.ts';
import { loadAccess, sessionOf } from './trpc.ts';

// Медиафайлы досье в хранилище сервера ([userstorage] store-dir) — /user-files/ (Vite и nginx его проксируют):
//  • POST /user-files/media/<досье> — тело запроса и есть файл (application/octet-stream, Content-Length обязателен).
//    Только редактор досье с действующим доступом; место — в счёт его квоты. Тип определяется по сигнатуре файла.
//    Ответ — JSON { url, size, mime } или { error: КОД } (тексты — apps/web/src/lib/errors.ts). Файл считается
//    непривязанным, пока не сохранён элемент досье с этим адресом (routers/dossiers.ts); непривязанные через час
//    убираются.
//  • POST /user-files/wacz/<досье>/<ссылка> — готовый WACZ, снятый другим сервисом, как архив ссылки досье
//    (archive/attach.ts): в счёт квоты, до WACZ_ATTACH_MAX_BYTES; проверяется, что это WACZ. Ответ — { archiveId }.
//  • GET /user-files/public/<токен>/<файл> — без входа, файл публичного досье по токену его ссылки.
//  • GET /user-files/guest/<код>/<файл> — файл досье, открытого гостю: по его сеансу (guest/access.ts).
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
      const [head] = await deps.dossiers.heads([req.params.dossierId], { noCovers: true });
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

    // Готовый WACZ с компьютера. Отказ по правам и квоте — до приёма тела; файл больше 25 МБ при отказе не
    // дочитывается (соединение закрывается), поэтому страница проверяет квоту и размер заранее.
    scope.post<{ Params: { dossierId: string; itemId: string } }>(`${WACZ_UPLOAD_PATH}/:dossierId/:itemId`, async (req, reply) => {
      const { userId } = await sessionOf(deps, req);
      if (!userId) return fail(req, reply, 401, 'NO_SESSION');
      const user = await deps.users.get(userId);
      if (!user) return fail(req, reply, 401, 'NO_SESSION');
      if (!(await loadAccess(deps, user.tgId)).active) return fail(req, reply, 403, 'SUBSCRIPTION_INACTIVE');
      // Раздел архивов выключен: подключённый файл было бы нечем ни показать, ни убрать.
      if (!deps.siteArchive) return fail(req, reply, 404, 'NOT_FOUND');
      if (!storeEnabled()) return fail(req, reply, 403, 'STORE_OFF');
      const place = { dossierId: req.params.dossierId, itemId: req.params.itemId };
      try {
        await checkAttachPlace(deps, userId, place);
      } catch (e) {
        if (e instanceof SaveFailed) return fail(req, reply, e.message === 'NO_RIGHTS' ? 403 : 404, e.message);
        throw e;
      }
      const declared = Number(req.headers['content-length']);
      if (!Number.isInteger(declared) || declared <= 0 || declared > WACZ_ATTACH_MAX_BYTES) return fail(req, reply, 413, 'WACZ_SIZE');
      const st = await storeView(deps, userId);
      if (st.state !== 'ok') return fail(req, reply, 403, st.state === 'off' ? 'STORE_OFF' : 'STORE_DENIED');
      if (st.used + declared > st.quota) return fail(req, reply, 403, 'STORE_QUOTA');
      const ctrl = new AbortController();
      req.raw.once('close', () => {
        if (!req.raw.complete) ctrl.abort();
      });
      try {
        const archiveId = await attachUploadedWacz(deps, userId, place, req.body as Readable, declared, ctrl.signal);
        req.log.info(`user-files: WACZ ${archiveId} к ссылке ${place.itemId} досье ${place.dossierId} — ${declared} байт`);
        return reply.header('Cache-Control', 'no-store').send({ archiveId });
      } catch (e) {
        if (e instanceof StoreRefused || e instanceof StoreOff) return fail(req, reply, 403, e.message);
        if (e instanceof MediaRefused) return fail(req, reply, 413, 'WACZ_SIZE');
        if (e instanceof WaczRefused) {
          req.log.info(`user-files: не WACZ (${e.detail})`);
          return fail(req, reply, 415, e.message);
        }
        if (e instanceof SaveFailed) return fail(req, reply, 409, e.message);
        if (ctrl.signal.aborted) return reply.code(499).send();
        req.log.warn(`user-files: WACZ к ссылке ${place.itemId} не сохранён: ${errorLine(e)}`);
        return fail(req, reply, 500, attachErrorCode(e) === 'ARCHIVE_ATTACH_FAILED' ? 'STORE_FAILED' : attachErrorCode(e));
      }
    });
  });

  app.get<{ Params: { dossierId: string; fileId: string } }>(`${SERVER_MEDIA_PATH}/:dossierId/:fileId`, async (req, reply) => {
    const { userId } = await sessionOf(deps, req);
    if (!userId) return reply.code(401).send();
    const [head] = await deps.dossiers.heads([req.params.dossierId], { noCovers: true });
    if (!head || !can(userId, 'read', head)) return reply.code(404).send();
    return sendMedia(req, reply, head.id, req.params.fileId);
  });

  // Публичная страница досье (/p/<токен>): тот же файл без входа, пока ссылка открыта.
  app.get<{ Params: { token: string; fileId: string } }>(`${PUBLIC_MEDIA_PATH}/:token/:fileId`, async (req, reply) => {
    const token = PublicToken.safeParse(req.params.token);
    const dossierId = token.success ? await deps.dossiers.findPublic(token.data) : null;
    if (!dossierId) return reply.code(404).send();
    return sendMedia(req, reply, dossierId, req.params.fileId);
  });

  // Страница гостя (/g/<код>): права — те же, что у самой страницы, на каждый файл заново.
  app.get<{ Params: { code: string; fileId: string } }>(`${GUEST_MEDIA_PATH}/:code/:fileId`, async (req, reply) => {
    const code = GuestCode.safeParse(req.params.code);
    const access = code.success ? await guestAccess(deps, req, code.data) : null;
    if (access?.kind !== 'dossier' || !(await guestObject(deps, access))) return reply.code(404).send();
    return sendMedia(req, reply, access.objectId, req.params.fileId);
  });

  async function sendMedia(req: FastifyRequest, reply: FastifyReply, dossierId: string, fileId: string) {
    const got = await openStoredMedia(deps, dossierId, fileId);
    if (!got) return reply.code(404).send();

    const etag = `"${got.file.sha256}"`;
    reply
      .header('ETag', etag)
      // Не хранить: права на досье у другого пользователя могут быть иными, а публичную ссылку могут закрыть.
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('Content-Disposition', 'inline');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.header('Content-Type', got.mime).header('Content-Length', got.file.size).send(got.open());
  }
}
