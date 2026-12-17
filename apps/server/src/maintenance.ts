import { createHmac, timingSafeEqual } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { config } from './config.ts';
import type { Deps } from './ports.ts';
import { sessionOf } from './trpc.ts';
import { appVersion } from './version.ts';

// Предупреждение об остановке сервиса: перед `systemctl stop` скрипт запускает tools/announce-stop.ts, тот просит
// сервер объявить остановку, и каждая открытая вкладка показывает отсчёт поверх страницы. Связь с вкладками — поток
// событий (SSE), а не опрос: таймеры фоновой вкладки браузер замедляет до раза в минуту, и предупреждение опоздало бы.
// Маршруты вкладок лежат под /trpc/, чтобы ни одному прокси не требовалось новое правило; команда — вне путей,
// которые nginx передаёт приложению, и с подписью на cookie-secret.

export const EVENTS_PATH = '/trpc/app.events';
export const STATUS_PATH = '/trpc/app.status';
export const ANNOUNCE_PATH = '/internal/announce-stop';

const SIGN_TTL_MS = 30_000;
/** Объявили, но не остановили (команда упала, stop не прошёл): через минуту после срока объявление снимается само. */
const FORGET_MS = 60_000;
/**
 * Чаще, чем proxy_read_timeout nginx (60 с) и простой соединения у Cloudflare (100 с). Событие, а не комментарий SSE:
 * по нему вкладка видит, что соединение живо (SILENCE_MS в apps/web/src/lib/maintenance.ts).
 */
const PING_MS = 20_000;
const MAX_PER_USER = 30;

export const announceSignature = (secret: string, ts: number, sec: number) =>
  createHmac('sha256', secret).update(`announce-stop\n${ts}\n${sec}`).digest('base64url');

function signed(body: { ts?: unknown; sec?: unknown; sig?: unknown } | null): body is { ts: number; sec: number; sig: string } {
  if (!body || typeof body.ts !== 'number' || typeof body.sec !== 'number' || typeof body.sig !== 'string') return false;
  if (Math.abs(Date.now() - body.ts) > SIGN_TTL_MS) return false;
  const want = Buffer.from(announceSignature(config.cookieSecret, body.ts, body.sec));
  const got = Buffer.from(body.sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function registerMaintenance(app: FastifyInstance, deps: Deps) {
  const tabs = new Map<PassThrough, string>();
  let stopAt: number | null = null;
  let forget: NodeJS.Timeout | undefined;
  let closing = false;

  // Остаток, а не время: часы компьютера пользователя могут расходиться с серверными.
  const state = () => ({ commit: appVersion.commit, stopInMs: stopAt === null ? null : Math.max(0, stopAt - Date.now()) });
  const message = (event: string) => `event: ${event}\ndata: ${JSON.stringify(state())}\n\n`;
  const tell = (text: string) => { for (const tab of tabs.keys()) tab.write(text); };

  const ping = setInterval(() => tell('event: ping\ndata: 1\n\n'), PING_MS);
  ping.unref();

  app.get(STATUS_PATH, async (_req, reply) => reply.header('Cache-Control', 'no-store').send(state()));

  app.get(EVENTS_PATH, async (req, reply) => {
    const { userId } = await sessionOf(deps, req);
    if (!userId) return reply.code(401).send();
    if (closing) return reply.code(503).send();
    if ([...tabs.values()].filter((id) => id === userId).length >= MAX_PER_USER) return reply.code(429).send();
    const tab = new PassThrough();
    tabs.set(tab, userId);
    tab.on('close', () => tabs.delete(tab));
    tab.write(message('state'));
    return reply
      .header('Content-Type', 'text/event-stream; charset=utf-8')
      .header('Cache-Control', 'private, no-store, no-transform')
      .header('X-Accel-Buffering', 'no') // nginx отдаёт события сразу, без своей настройки
      .send(tab);
  });

  app.post(ANNOUNCE_PATH, async (req, reply) => {
    const body = req.body as Parameters<typeof signed>[0];
    if (!signed(body)) return reply.code(403).send({ error: 'BAD_SIGNATURE' });
    if (!Number.isInteger(body.sec) || body.sec < 0 || body.sec > 600) return reply.code(400).send({ error: 'BAD_SECONDS' });
    clearTimeout(forget);
    // 0 — отмена объявления.
    stopAt = body.sec ? Date.now() + body.sec * 1000 : null;
    if (stopAt !== null) {
      forget = setTimeout(() => { stopAt = null; tell(message('state')); }, body.sec * 1000 + FORGET_MS);
      forget.unref();
    }
    tell(message('state'));
    const users = new Set(tabs.values()).size;
    req.log.info(stopAt === null ? 'объявление об остановке отменено' : `остановка через ${body.sec} с объявлена: вкладок ${tabs.size}, пользователей ${users}`);
    return { tabs: tabs.size, users };
  });

  // Остановка (и без объявления тоже): вкладки узнают о ней сразу, а открытые потоки не держат закрытие сервера.
  app.addHook('preClose', async () => {
    closing = true;
    clearInterval(ping);
    clearTimeout(forget);
    for (const tab of tabs.keys()) tab.end(message('bye'));
  });
}
