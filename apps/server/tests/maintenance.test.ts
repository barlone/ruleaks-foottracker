import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import type { Deps } from '../src/ports.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { config } = await import('../src/config.ts');
const { ANNOUNCE_PATH, announceSignature, EVENTS_PATH, registerMaintenance, STATUS_PATH } = await import('../src/maintenance.ts');
const { closeHttp } = await import('../src/shutdown.ts');
const { readProbe } = await import('../../web/src/lib/maintenance.ts');

test('tabs learn about a planned stop, its cancel and the stop itself', async () => {
  const app = Fastify();
  await app.register(cookie, { secret: config.cookieSecret });
  const deps = { sessions: { get: async (id: string) => (id === 's' ? { userId: 'u' } : null) }, soloUserId: 'u' } as unknown as Deps;
  registerMaintenance(app, deps);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const announce = (sec: number, over: object = {}) => {
    const ts = Date.now();
    return fetch(base + ANNOUNCE_PATH, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ts, sec, sig: announceSignature(config.cookieSecret, ts, sec), ...over }) });
  };
  const status = async () => (await (await fetch(base + STATUS_PATH)).json() as { stopInMs: number | null }).stopInMs;

  assert.equal((await fetch(base + EVENTS_PATH)).status, 401);
  const stream = await fetch(base + EVENTS_PATH, { headers: { cookie: `${config.sessionCookie}=${encodeURIComponent(app.signCookie('s'))}` } });
  assert.match(stream.headers.get('content-type')!, /^text\/event-stream/);
  assert.equal(stream.headers.get('x-accel-buffering'), 'no');
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  const next = async () => {
    const [, event, data] = /^event: (\w+)\ndata: (.*)\n\n$/.exec((await reader.read()).value!)!;
    return { event, stop: (JSON.parse(data!) as { stopInMs: number | null }).stopInMs };
  };
  assert.deepEqual(await next(), { event: 'state', stop: null });

  for (const bad of [{ sig: 'x' }, { sec: 20 }, { ts: 1 }]) assert.equal((await announce(15, bad)).status, 403);
  assert.equal(await status(), null);

  assert.deepEqual(await (await announce(15)).json(), { tabs: 1, users: 1 });
  const warned = await next();
  assert.ok(warned.event === 'state' && warned.stop! > 14_000 && warned.stop! <= 15_000);
  assert.ok((await status())! > 0);
  await announce(0);
  assert.deepEqual(await next(), { event: 'state', stop: null });

  // Открытый поток не держит остановку.
  const t0 = Date.now();
  const closed = closeHttp(app);
  assert.equal((await next()).event, 'bye');
  assert.equal((await reader.read()).done, true);
  await closed;
  assert.ok(Date.now() - t0 < 2000);
});

test('the page tells a stopped service from a refusal', () => {
  assert.deepEqual(readProbe(502, null), { kind: 'down' });
  assert.deepEqual(readProbe(404, { error: 'x' }), { kind: 'up', state: null });
  assert.deepEqual(readProbe(200, { commit: 'a', stopInMs: null }), { kind: 'up', state: { commit: 'a', stopInMs: null } });
});
