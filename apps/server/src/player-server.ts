import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { registerWaczRoute } from './archive/player.ts';
import type { Deps } from './ports.ts';

// Плеер WACZ для разработки ([site-archive] player-port): второй сервер на 127.0.0.1:<порт> делает то же, что на проде
// nginx поддомена waczplayer (deploy/nginx/waczplayer.conf.example) — отдаёт apps/waczplayer/public с теми же
// заголовками (своя CSP с закрытой сетью, без X-Frame-Options, frame-ancestors — только сайт) и /wacz/ — файл архива
// по токену. Отдельный порт — отдельный origin: архивный JS не получает origin сайта. Cookie не читаются вовсе.
// На проде (player-port = 0) не запускается.

const ROOT = fileURLToPath(new URL('../../waczplayer/public/', import.meta.url));

/** Заголовки страницы плеера — те же, что в waczplayer.conf.example. frameAncestors — origin сайта. */
export function playerHeaders(frameAncestors: string): Record<string, string> {
  return {
    'Content-Security-Policy': [
      "default-src 'self'", "script-src 'self'", "worker-src 'self'", "connect-src 'self'", "img-src 'self' data: blob:",
      "media-src 'self' blob:", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "frame-src 'self'",
      "object-src 'none'", "base-uri 'none'", "form-action 'none'", `frame-ancestors ${frameAncestors}`,
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=()',
  };
}

export async function startPlayerServer(deps: Deps, port: number, siteOrigins: string[], log: (m: string) => void): Promise<FastifyInstance> {
  // Токен в пути /wacz/<токен>/ длиннее 100 символов — предела параметра Fastify по умолчанию.
  const app = Fastify({ logger: false, routerOptions: { maxParamLength: 5000 } });
  const headers = playerHeaders(siteOrigins.join(' '));

  // Только чтение, как в nginx поддомена.
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply.code(405).send();
  });
  app.addHook('onSend', async (req, reply, payload) => {
    for (const [k, v] of Object.entries(headers)) if (!reply.getHeader(k)) reply.header(k, v);
    if (req.url.split('?')[0] === '/replay/sw.js') reply.header('Cache-Control', 'no-cache').header('Service-Worker-Allowed', '/');
    return payload;
  });

  registerWaczRoute(app, deps);
  await app.register(fastifyStatic, { root: ROOT, index: 'index.html', cacheControl: false });
  await app.listen({ host: '127.0.0.1', port });
  log(`плеер WACZ: http://localhost:${port} (${ROOT})`);
  return app;
}
