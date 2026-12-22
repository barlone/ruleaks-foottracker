import type { FastifyInstance } from 'fastify';
import { appConfig } from './config.ts';
import { OutboundBlocked, outboundFetch, readBytes } from './pages/outbound.ts';
import type { Deps } from './ports.ts';
import { sessionOf } from './trpc.ts';
import { photoUrlOf, VK_PHOTO_PATH } from './vk/photos.ts';

// Картинки VK (аватары «Поиска по VK»): GET /geo/vk-photo/<подпись>/<адрес>. Сервер сам забирает картинку
// с CDN VK и отдаёт её вошедшему пользователю (почему не напрямую — vk/photos.ts). Адрес принимается только с
// нашей подписью, уходит через outboundFetch (только публичные адреса, редиректы проверяются), отдаётся только
// картинка и не больше MAX_BYTES.

const MAX_BYTES = 20 * 1024 * 1024;
const IMAGE = /^image\/(jpeg|png|webp|gif)$/;

export function registerVkPhotoFiles(app: FastifyInstance, deps: Deps) {
  if (!appConfig.vk.search) return;

  app.get<{ Params: { sig: string; data: string } }>(`${VK_PHOTO_PATH}/:sig/:data`, async (req, reply) => {
    if ((await sessionOf(deps, req)).userId === null) return reply.code(401).send();
    const url = photoUrlOf(req.params.sig, req.params.data);
    if (!url) return reply.code(404).send();

    let res: Response;
    try {
      res = await outboundFetch(url, { method: 'GET', headers: { accept: 'image/*' }, follow: true, signal: AbortSignal.timeout(appConfig.vk.timeoutMs * 2) });
    } catch (e) {
      req.log.warn(`vk-photo: ${e instanceof OutboundBlocked ? 'адрес не разрешён' : 'картинка не получена'}: ${e instanceof Error ? e.message : String(e)}`);
      return reply.code(502).send();
    }
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!res.ok || !IMAGE.test(type) || Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      return reply.code(res.status === 404 ? 404 : 502).send();
    }
    // Обрыв посреди картинки — тот же отказ, что и нет ответа.
    const body = await readBytes(res, MAX_BYTES).catch(() => null);
    if (!body) return reply.code(502).send();
    // В кэше браузера картинка не остаётся: по ней видно, кого искали (в самом поиске по VK истории тоже нет).
    return reply
      .header('Content-Type', type)
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .send(body);
  });
}
