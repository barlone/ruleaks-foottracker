import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, diffieHellman } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { newId } from '@ft/shared';
import type { Deps } from '../src/ports.ts';

// Воркеры через WireGuard: приглашение, привязка по адресу ключа входа, запросы только с адреса воркера в туннеле,
// файл пиров wgw, прокси шлюза. Шлюз — свой HTTP-сервер на 127.0.0.1; адреса туннеля подставляются в inject.

const gatewaySeen: { url: string; auth: string | undefined }[] = [];
/** Заголовок Sequence-Code последнего запроса к шлюзу. */
let gatewaySeq: string | string[] | undefined;
const gateway = createServer((req, res) => {
  gatewaySeen.push({ url: req.url!, auth: req.headers.authorization });
  gatewaySeq = req.headers['sequence-code'];
  if (req.url!.endsWith('/broken')) return void req.socket.destroy();
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true, url: req.url }));
});
await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
const gatewayPort = (gateway.address() as { port: number }).port;

const WGW_PUB = Buffer.alloc(32, 7).toString('base64');
Object.assign(process.env, {
  FT_CONFIG: resolve('apps/server/tests/test.ini'),
  FT_CONFIG_WORKERS: 'true',
  FT_WORKERS_TRANSPORT: 'wireguard',
  FT_WORKERS_WG_PUBLIC_KEY: WGW_PUB,
  FT_WORKERS_RELAYS: 'relay.example.net:51821, 192.0.2.10:51821',
  FT_API_ENABLED: 'true',
  FT_API_BASE_URL: `http://127.0.0.1:${gatewayPort}`,
});
const { memoryStore } = await import('../src/deps.ts');
const { workersRouter } = await import('../src/routers/workers.ts');
const { registerWorkerApi } = await import('../src/worker-api.ts');
const { registerGatewayProxy } = await import('../src/worker-listener.ts');
const { appConfig } = await import('../src/config.ts');
const wgMod = await import('../src/workers-wg.ts');
const { decodeInvite, renderPeers, setPeersWriter, WgPeersWriter, wgKeyPair, isWgPublicKey, REVOKED_PEER_MS } = wgMod;

test.after(() => { gateway.closeAllConnections(); gateway.close(); });

const wg = appConfig.workers.wg!;

function setup() {
  const deps = { ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null, gateway: {} } as unknown as Deps;
  const app = Fastify();
  const synced: number[] = [];
  registerWorkerApi(app, deps, [], { wg, peers: { sync: async () => void synced.push(Date.now()), linger: () => () => {} } });
  registerGatewayProxy(app, deps, wg);
  return { deps, app, synced };
}

const caller = (deps: Deps, id: string) =>
  workersRouter.createCaller({ deps, user: { id, settings: {}, access: { active: true } }, sessionId: 's', ip: 'test' } as never);

async function invite(deps: Deps, owner: string) {
  const r = await caller(deps, owner).pair({ shared: false });
  assert.equal(r.kind, 'invite');
  const inv = decodeInvite((r as { invite: string }).invite);
  assert.ok(inv);
  return inv;
}

test('config: wireguard transport resolves the tunnel address and the gateway proxy url', () => {
  assert.equal(wg.prefix, '10.78');
  assert.equal(wg.siteAddress, '10.78.0.1');
  assert.deepEqual(wg.relays, ['relay.example.net:51821', '192.0.2.10:51821']);
  assert.equal(appConfig.workers.gatewayUrl, 'http://10.78.0.1:8090/worker/v1/gw');
});

test('config: [workers] gateway-url sends wireguard workers to the gateway directly, https only', async () => {
  const { loadConfig, ConfigError } = await import('@ft/config');
  const load = (url: string) => {
    process.env.FT_WORKERS_GATEWAY_URL = url;
    try { return loadConfig(); } finally { delete process.env.FT_WORKERS_GATEWAY_URL; }
  };
  assert.equal(load('https://api.example.net/').workers.gatewayUrl, 'https://api.example.net');
  assert.equal(load('').workers.gatewayUrl, 'http://10.78.0.1:8090/worker/v1/gw');
  for (const bad of ['http://api.example.net', 'https://user@api.example.net', 'ftp://api.example.net']) {
    assert.throws(() => load(bad), ConfigError, bad);
  }
});

test('config: the tunnel subnet must be private and a relay port real', async () => {
  const { loadConfig, ConfigError } = await import('@ft/config');
  const load = (name: string, value: string) => {
    process.env[name] = value;
    try { return loadConfig(); } finally { delete process.env[name]; }
  };
  for (const ok of ['10.78.0.0/16', '172.20.0.0/16', '192.168.0.0/16', '100.64.0.0/16']) assert.ok(load('FT_WORKERS_WG_SUBNET', ok), ok);
  for (const bad of ['0.0.0.0/16', '8.8.0.0/16', '127.0.0.0/16', '172.32.0.0/16', '224.0.0.0/16']) assert.throws(() => load('FT_WORKERS_WG_SUBNET', bad), ConfigError, bad);
  assert.throws(() => load('FT_WORKERS_RELAYS', 'relay.example.net:0'), ConfigError);
});

test('generated keys are a real X25519 pair in wg format', () => {
  const a = wgKeyPair();
  const b = wgKeyPair();
  for (const k of [a.privateKey, a.publicKey, b.publicKey]) assert.equal(Buffer.from(k, 'base64').length, 32);
  assert.ok(isWgPublicKey(a.publicKey) && !isWgPublicKey('x'.repeat(44)));
  const priv = (k: { privateKey: string; publicKey: string }) => createPrivateKey({
    key: { kty: 'OKP', crv: 'X25519', d: Buffer.from(k.privateKey, 'base64').toString('base64url'), x: Buffer.from(k.publicKey, 'base64').toString('base64url') }, format: 'jwk',
  });
  const pub = (k: string) => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(k, 'base64').toString('base64url') }, format: 'jwk' });
  assert.deepEqual(diffieHellman({ privateKey: priv(a), publicKey: pub(b.publicKey) }), diffieHellman({ privateKey: priv(b), publicKey: pub(a.publicKey) }));
});

test('invite carries relays, the wgw key and an entry key, but not the site address', async () => {
  const { deps } = setup();
  const owner = (await deps.users.upsertByTgId({ tgId: '1', displayName: 'o' })).id;
  const inv = await invite(deps, owner);
  assert.deepEqual(inv.r, wg.relays);
  assert.equal(inv.k, WGW_PUB);
  assert.equal(inv.a, '10.78.0.1:8090');
  assert.match(inv.i, /^10\.78\.255\.\d+$/);
  assert.ok(inv.x * 1000 > Date.now());
  assert.equal(inv.v, 2);
  assert.match(inv.c, /^[A-Za-z0-9_-]{32}$/);
  // Открытый ключ входа — в пирах wgw.
  const entries = await deps.pairings.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.ip, inv.i);
  // Новое приглашение того же пользователя гасит прежнее.
  await invite(deps, owner);
  assert.equal((await deps.pairings.entries()).length, 1);
});

test('pair: only from the entry address of a live invite, once; then requests only from the tunnel address', async () => {
  const { deps, app, synced } = setup();
  const owner = (await deps.users.upsertByTgId({ tgId: '2', displayName: 'o' })).id;
  const inv = await invite(deps, owner);
  const key = wgKeyPair().publicKey;
  const pair = (remoteAddress: string, wgPublicKey = key, inviteCode = inv.c) => app.inject({
    method: 'POST', url: '/worker/v1/pair', remoteAddress,
    payload: { name: 'w', platform: 'test', version: '0', wgPublicKey, inviteCode },
  });

  assert.equal((await pair('10.78.1.1')).statusCode, 403);
  assert.equal((await pair('203.0.113.5')).statusCode, 403);
  // С адреса ключа входа, но без кода из приглашения (на адресе ещё мог стоять прежний ключ): отказ, приглашение цело.
  assert.equal((await pair(inv.i, key, 'x'.repeat(32))).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/worker/v1/pair', remoteAddress: inv.i, payload: { name: 'w', platform: 'test', version: '0', wgPublicKey: key } })).statusCode, 400);
  assert.equal((await deps.pairings.entries()).length, 1);
  const ok = await pair(inv.i);
  assert.equal(ok.statusCode, 200);
  const body = ok.json() as { workerId: string; secret: string; tunnel: { address: string; mtu: number }; relays: string[] };
  assert.match(body.tunnel.address, /^10\.78\.(\d+)\.(\d+)$/);
  assert.ok(!body.tunnel.address.startsWith('10.78.255.') && !body.tunnel.address.startsWith('10.78.0.'));
  assert.deepEqual(body.relays, wg.relays);
  assert.equal((await pair(inv.i)).statusCode, 403, 'приглашение одноразовое');
  assert.equal((await deps.pairings.entries()).length, 0);
  // Пиры пересобираются после ответа (пир входа ещё нужен ответу).
  await new Promise((r) => setTimeout(r, 2_300));
  assert.equal(synced.length, 1);

  const hello = (remoteAddress: string) => app.inject({
    method: 'POST', url: '/worker/v1/hello', remoteAddress,
    headers: { authorization: `Bearer ${body.workerId}.${body.secret}` },
    payload: { version: '0', platform: 'test', capabilities: ['gateway'], slots: 1 },
  });
  assert.equal((await hello('10.78.9.9')).statusCode, 401, 'секрет без ключа туннеля бесполезен');
  const h = await hello(body.tunnel.address);
  assert.equal(h.statusCode, 200);
  assert.deepEqual((h.json() as { relays: string[] }).relays, wg.relays);

  // Ключ действующего воркера второй раз не привязать.
  const again = await invite(deps, owner);
  assert.equal((await pair(again.i, key, again.c)).statusCode, 409);
});

test('peers file: workers and live invites; a revoked worker stays a day; atomic rewrite only on change', async (t) => {
  const { deps } = setup();
  const dir = await mkdtemp(join(tmpdir(), 'wgw-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'sub', 'wgw-peers.conf');
  const logs: string[] = [];
  const writer = new WgPeersWriter(deps, { ...wg, peersFile: file }, (m) => logs.push(m));
  setPeersWriter(writer);
  t.after(() => setPeersWriter(null));
  const owner = (await deps.users.upsertByTgId({ tgId: '3', displayName: 'o' })).id;
  const k1 = wgKeyPair().publicKey;
  const w = await deps.workers.create({ id: crypto.randomUUID(), ownerId: owner, name: 'a', secretHash: 'x', createdBy: owner, wgPublicKey: k1, tunnelIp: '10.78.3.4' });
  const inv = await invite(deps, owner); // peersChanged → writer.sync
  let text = await readFile(file, 'utf8');
  assert.match(text, new RegExp(`PublicKey = ${k1.replace(/[+/]/g, '\\$&')}\nAllowedIPs = 10\\.78\\.3\\.4/32`));
  assert.match(text, new RegExp(`AllowedIPs = ${inv.i.replace(/\./g, '\\.')}/32`));
  assert.equal(text, renderPeers([...await deps.workers.wgPeers(REVOKED_PEER_MS), ...await deps.pairings.entries()]));
  const writes = logs.length;
  await writer.sync();
  assert.equal(logs.length, writes, 'без изменений файл не переписывается');

  await deps.workers.revoke(w.id);
  assert.equal((await deps.workers.wgPeers(REVOKED_PEER_MS)).length, 1);
  assert.equal((await deps.workers.wgPeers(0)).length, 0);
  text = await readFile(file, 'utf8');
  for (const line of text.split('\n')) assert.match(line, /^(#.*|\[Peer\]|PublicKey = [A-Za-z0-9+/]{43}=|AllowedIPs = 10\.78\.\d+\.\d+\/32|)$/);
  // Погашенное приглашение: его пир остаётся в файле, пока ответ на привязку не ушёл, и исчезает после отпускания.
  const spent = await deps.pairings.consumeEntry(inv.i, inv.c);
  assert.ok(spent);
  const release = writer.linger({ publicKey: spent.entryKey, ip: inv.i }, 30_000);
  await writer.sync();
  assert.match(await readFile(file, 'utf8'), new RegExp(`AllowedIPs = ${inv.i.replace(/\./g, '\\.')}/32`));
  release();
  await writer.sync();
  assert.doesNotMatch(await readFile(file, 'utf8'), new RegExp(`AllowedIPs = ${inv.i.replace(/\./g, '\\.')}/32`));
});

test('gateway proxy: active tunnel workers only, gateway methods only, token passed through', async () => {
  const { deps, app } = setup();
  const owner = (await deps.users.upsertByTgId({ tgId: '4', displayName: 'o' })).id;
  const w = await deps.workers.create({ id: crypto.randomUUID(), ownerId: owner, name: 'a', secretHash: 'x', createdBy: owner, wgPublicKey: wgKeyPair().publicKey, tunnelIp: '10.78.5.6' });
  const get = (url: string, remoteAddress = '10.78.5.6', authorization = '11111111-2222-3333-4444-555555555555') =>
    app.inject({ method: 'GET', url, remoteAddress, headers: { authorization } });

  const ok = await get('/worker/v1/gw/ruleaks/v1/raw_search.byphone?phone=79161234567');
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(gatewaySeen.at(-1), { url: '/ruleaks/v1/raw_search.byphone?phone=79161234567', auth: '11111111-2222-3333-4444-555555555555' });
  assert.equal((await get('/worker/v1/gw/tgcmnts/v1/comments.get?user=1')).statusCode, 200);

  // Шлюз оборвал соединение: 503 — по нему воркер повторяет запрос.
  const broken = await get('/worker/v1/gw/ruleaks/v1/broken');
  assert.deepEqual([broken.statusCode, broken.body.includes('GATEWAY_UNREACHABLE')], [503, true]);

  // Пределы шлюза и код последовательности: без них воркер ждал бы интервал перед каждым запросом.
  assert.equal((await get('/worker/v1/gw/limits')).statusCode, 200);
  assert.equal(gatewaySeen.at(-1)!.url, '/limits');
  const withCode = (code: string) => app.inject({
    method: 'GET', url: '/worker/v1/gw/ruleaks/v1/x', remoteAddress: '10.78.5.6', headers: { authorization: 'token', 'sequence-code': code },
  });
  assert.equal((await withCode('4294967295')).statusCode, 200);
  assert.equal(gatewaySeq, '4294967295');

  const before = gatewaySeen.length;
  assert.equal((await withCode('1, 2')).statusCode, 400);
  assert.equal((await get('/worker/v1/gw/limits/x')).statusCode, 404);
  assert.equal((await get('/worker/v1/gw/ruleaks/v1/x', '10.78.5.7')).statusCode, 401, 'не адрес воркера');
  assert.equal((await get('/worker/v1/gw/admin/v1/tokens')).statusCode, 404);
  assert.equal((await get('/worker/v1/gw/ruleaks/v1/../../admin')).statusCode, 404);
  assert.equal((await get('/worker/v1/gw/ruleaks/v1/x', '10.78.5.6', 'a b')).statusCode, 400);
  assert.equal(gatewaySeen.length, before, 'отказы до шлюза не доходят');

  // Отзыв: прокси узнаёт воркера по адресу не дольше 15 с кэша, сам адрес воркеру больше не принадлежит.
  await deps.workers.revoke(w.id);
  assert.equal(await deps.workers.byTunnelIp('10.78.5.6'), null);
});

test('step result: a body over the common limit is accepted, a foreign one is refused before it is read', async () => {
  const { deps, app } = setup();
  const owner = (await deps.users.upsertByTgId({ tgId: '30', displayName: 'x' })).id;
  const id = newId();
  const secret = 's'.repeat(32);
  await deps.workers.create({ id, ownerId: owner, name: 'w', secretHash: createHash('sha256').update(secret).digest('hex'), createdBy: owner, tunnelIp: '10.78.1.5' });
  const send = (auth: string, payload: string) => app.inject({
    method: 'POST', url: `/worker/v1/tasks/${newId()}/result`, remoteAddress: '10.78.1.5',
    headers: { authorization: `Bearer ${id}.${auth}`, 'content-type': 'application/json' }, payload,
  });
  const big = JSON.stringify({ boot: 'bootboot', seq: 0, result: 'x'.repeat(20 * 1024 * 1024) });
  const ok = await send(secret, big);
  assert.deepEqual([ok.statusCode, ok.json()], [200, { state: 'lost' }]);
  assert.equal((await send('z'.repeat(32), '{ не JSON')).statusCode, 401);
  assert.equal((await send(secret, '{ не JSON')).statusCode, 400);
});
