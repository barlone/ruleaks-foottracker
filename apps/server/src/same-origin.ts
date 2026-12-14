import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DRIVE_CALLBACK_PATH } from './archive/paths.ts';
import { config, appConfig } from './config.ts';

// Для изменений браузер должен предъявить точный Origin, включая схему и порт.
export function crossSiteReason(req: FastifyRequest, publicOrigin = config.siteUrl): string | null {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return 'fetch-site';
  const origin = req.headers.origin;
  const read = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (origin === undefined) return read ? null : 'missing origin';
  const expected = publicOrigin || req.protocol + '://' + req.headers.host;
  if (origin === expected) return null;
  // Поддомен плеера передаёт только подписанный токен и запрашивает архив с собственного origin.
  if (read && req.url.startsWith('/wacz/') && !req.headers.cookie && origin === appConfig.siteArchive.playerUrl) return null;
  return 'origin mismatch';
}

/**
 * Адреса, куда браузер приходит с чужого сайта по задумке: возврат из Google после подключения Диска
 * (accounts.google.com → сюда). Защищён подписанным одноразовым state, привязанным к пользователю (archive-files.ts).
 */
const CROSS_SITE_ENTRY = new Set([DRIVE_CALLBACK_PATH]);

/**
 * auth = none: входа нет, каждый запрос — соло-пользователь, сервер слушает только свою машину. Чужая страница, чьё
 * имя перепривязано на 127.0.0.1 (DNS rebinding), для браузера «тот же источник» — Sec-Fetch-Site: same-origin —
 * и прошла бы проверку ниже. Отличает её только Host: там чужое имя. Поэтому в этом режиме принимаются запросы
 * лишь на локальные имена (заголовок Host, не X-Forwarded-Host).
 */
const LOCAL_HOST_RE = /^(localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** Хук на все маршруты (кроме /health и CROSS_SITE_ENTRY): /trpc, /geo, /scans, /site-archive и будущие. */
export function registerSameOriginGuard(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    if (/^\/(trpc|user-files|scans|site-archive|worker|wacz|geo\/vk-photo)(\/|$)/.test(req.url)) reply.header('Cache-Control', 'private, no-store');
    // Воркеры используют собственную авторизацию. worker-api отвергает браузерные заголовки.
    if (req.url.startsWith('/worker/v1/') && !req.headers.cookie && !req.headers.origin && !req.headers['sec-fetch-site']) return;
    if (config.authMode === 'none' && !LOCAL_HOST_RE.test(req.headers.host ?? '')) {
      req.log.warn(`запрос на чужое имя хоста отклонён (auth = none): ${String(req.headers.host).slice(0, 100)}`);
      return reply.code(403).header('Cache-Control', 'no-store').send({ error: 'BAD_HOST' });
    }
    if (req.method === 'GET' && CROSS_SITE_ENTRY.has(req.url.split('?')[0]!)) return;
    const reason = crossSiteReason(req);
    if (!reason) return;
    req.log.warn({ method: req.method, route: req.routeOptions.url, reason }, 'cross-site request denied');
    return reply.code(403).header('Cache-Control', 'no-store').send({ error: 'CROSS_SITE' });
  });
}
