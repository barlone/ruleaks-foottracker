import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { execFileSync, spawnSync } from 'node:child_process';
import { connect, createServer, type ConnectionOptions } from 'node:tls';
import Fastify, { type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import { fastifyTRPCPlugin } from '@trpc/server/adapters/fastify';
import { Uint8ArrayReader, ZipReader, TextWriter } from '@zip.js/zip.js';
import { loadConfig, type DbConfig } from '@ft/config';
import { hashPassword, verifyPassword, validPasswordHash } from '../../../packages/config/src/password.ts';
import { clientConfig, openClient } from '../../../packages/db/src/pg.ts';
import { GLYPHS, HttpUrl, MediaItem, newId, mediaUrlOk, serverMediaUrl, SERVER_MEDIA_MAX_BYTES } from '@ft/shared';
import { localGuard, pgGuard, type AuthGuard } from '../src/auth-guard.ts';
import { makeLoginLink, verifyLoginLink, LoginLink } from '../src/adapters/login-link.ts';
import { PgUsers } from '../src/adapters/postgres/users.ts';
import { PgArchiveStore } from '../src/adapters/postgres/archiveStore.ts';
import { likePattern } from '../src/adapters/postgres/db.ts';
import { initArchiveStore, storeMedia, offloadDossierMedia } from '../src/archive/store.ts';
import { exportDossier } from '../src/export/build.ts';
import { readPackage, MAX_IMPORT_BYTES } from '../src/export/read.ts';
import { applyPackage, previewPackage } from '../src/export/import.ts';
import { writeXlsx } from '../src/xlsx/xlsx.ts';
import { closeHttp, shutdown } from '../src/shutdown.ts';
import type { Deps, Task, UserRepo, ArchiveStoreRepo } from '../src/ports.ts';
import { cluster } from './cluster.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { config } = await import('../src/config.ts');
const { registerSameOriginGuard, crossSiteReason } = await import('../src/same-origin.ts');
const { registerUserFiles } = await import('../src/user-files.ts');
const { makeState, readState } = await import('../src/archive-files.ts');
const { confirmedRecipient } = await import('../src/notify/share.ts');
const { makeCreateContext } = await import('../src/trpc.ts');
const { adminRouter } = await import('../src/routers/admin.ts');
const { checkCaptureUrl } = await import('../src/routers/siteArchive.ts');
const { pdfGlyph } = await import('../src/pdf/report.ts');
const { Runner } = await import('../src/tasks/runner.ts');

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ft-p2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function memory(t: TestContext) {
  const d = { ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null,
    bot: { getAccess: async () => ({ active: true }) } } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  return d;
}

async function guardCases(open: (clock: () => number) => AuthGuard) {
  let time = 1_900_000_000_000;
  const a = open(() => time), b = open(() => time);
  try {
    const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).reserve('password', 'ip')));
    assert.equal(attempts.filter(Boolean).length, 5);
    await a.release('password', attempts.find(Boolean)!);
    assert.ok(await b.reserve('password', 'ip'));
    time += 59999;
    assert.equal(await a.reserve('password', 'ip'), null);
    time++;
    assert.ok(await a.reserve('password', 'ip'));
    for (const kind of ['password', 'pair'] as const) {
      time += 60_000;
      const n = kind === 'password' ? 60 : 30;
      const keys = await Promise.all(Array.from({ length: n + 2 }, (_, i) => (i % 2 ? a : b).reserve(kind, 'test-' + i)));
      assert.equal(keys.filter(Boolean).length, n);
      assert.equal(await a.reserve(kind, 'new'), null);
    }
    const link = LoginLink.parse(Object.fromEntries(new URL(makeLoginLink('test', 'https://example.org', '5151', {}, time)).searchParams));
    const use = (guard: AuthGuard) => verifyLoginLink(guard, 'test', link, 1000, time);
    assert.equal((await Promise.all([use(a), use(b)])).filter(v => v.ok).length, 1);
    const restarted = open(() => time);
    try {
      assert.deepEqual(await use(restarted), { ok: false, code: 'LINK_USED' });
      assert.equal(await restarted.reserve('pair', 'new'), null);
      time += 1000;
      assert.deepEqual(await use(restarted), { ok: false, code: 'LINK_EXPIRED' });
    } finally { restarted.close?.(); }
  } finally { a.close?.(); b.close?.(); }
}

test('2.2 persistent counters, sliding limits and single-use links across two instances', async t => {
  const path = join(await temp(t), 'state.db');
  await guardCases(clock => localGuard(path, clock));
  const state = makeState('owner', '/');
  const a = localGuard(path);
  assert.equal(await readState(a, 'stranger', state), null);
  assert.ok(await readState(a, 'owner', state));
  a.close?.();
  const b = localGuard(path);
  assert.equal(await readState(b, 'owner', state), null);
  b.close?.();
});

async function directoryCases(users: UserRepo) {
  const first = { tgId: '11111', displayName: 'One' };
  const deps = { users } as Deps;
  const { id } = await users.upsertByTgId({ ...first, username: 'tester' });
  await users.upsertByTgId(first);
  assert.equal((await confirmedRecipient(deps, '@tester', id)).id, id);
  await users.upsertByTgId({ ...first, username: null });
  assert.equal(await users.findByUsername('tester'), null);
  await users.upsertByTgId({ ...first, username: 'tester' });
  await users.upsertByTgId({ ...first, username: 'changed' });
  assert.equal(await users.findByUsername('tester'), null);
  const second = await users.upsertByTgId({ tgId: '22222', displayName: 'Two', username: 'CHANGED' });
  assert.equal((await users.findByUsername('changed'))!.id, second.id);
  await assert.rejects(confirmedRecipient(deps, '@changed', id), /RECIPIENT_CHANGED/);
  assert.equal((await confirmedRecipient(deps, first.tgId, id)).id, id);
  return id;
}

async function diskCases(repo: ArchiveStoreRepo, ownerId: string) {
  await repo.setQuota([ownerId], 1000, ownerId);
  await repo.setSettings({ defaultQuota: 0, totalLimit: 0, minFree: 100 }, ownerId);
  const reserve = () => repo.reserve([{
    id: newId(), ownerId, kind: 'media', itemId: null, dossierId: newId(), archiveId: null,
    size: 65, format: 'upload', mime: null, sha256: '0'.repeat(64),
  }], async () => 200);
  const outcomes = await Promise.allSettled([reserve(), reserve()]);
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(outcomes.some(r => r.status === 'rejected' && r.reason.message === 'STORE_FULL'));
  assert.equal((await repo.usage(ownerId)).used, 65);
}

test('2.6, 3.3 recipient reassignment and concurrent disk reservations in memory', async t => {
  const d = memory(t);
  await diskCases(d.archiveStore, await directoryCases(d.users));
});

test('PostgreSQL shared guards, usernames, free space, literal LIKE and mandatory TLS', {
  skip: process.env.FT_TEST_PG_BIN ? false : 'Set FT_TEST_PG_BIN for PostgreSQL integration',
}, async t => {
  const { pool, close } = await cluster(process.env.FT_TEST_PG_BIN!);
  t.after(close);
  await t.test('2.2 concurrent transactions share counters and nonces', () => guardCases(clock => pgGuard(pool, clock)));
  const owner = await directoryCases(new PgUsers(pool));
  await t.test('3.3 serialized disk checks', () => diskCases(new PgArchiveStore(pool), owner));
  await t.test('2.8 LIKE treats wildcard characters, quotes and backslashes literally', async () => {
    for (const value of ['%', '_', '\\', "O'Brien", 'a%_b']) {
      const r = await pool.query('SELECT v FROM unnest($1::text[]) AS v WHERE v ILIKE $2',
        [['abc', 'prefix' + value + 'suffix'], likePattern(value)]);
      assert.deepEqual(r.rows, [{ v: 'prefix' + value + 'suffix' }]);
    }
  });
  await t.test('3.6 no fallback on a server without TLS', async () => {
    const d = { ...loadConfig().projectDb, host: '127.0.0.1', port: pool.options.port!, sslmode: 'verify-full' as const };
    await assert.rejects(openClient(d, 'p2-test'), /does not support SSL/i);
  });
});

test('2.3 salted, versioned scrypt with fixed cost, legacy hashes rejected', async t => {
  const hash = await hashPassword('synthetic');
  assert.ok(validPasswordHash(hash));
  assert.notEqual(hash, await hashPassword('synthetic'));
  assert.ok(await verifyPassword('synthetic', hash));
  assert.ok(!await verifyPassword('other', hash));
  assert.ok(!validPasswordHash(hash.replace('131072', '1')));
  assert.ok(!validPasswordHash('a'.repeat(64)));
  const path = join(await temp(t), 'auth.ini');
  const old = process.env.FT_CONFIG;
  try {
    process.env.FT_CONFIG = path;
    await writeFile(path, '[config]\nauth=password-sha256\npassword-sha256=' + hash);
    assert.equal(loadConfig().auth.passwordSha256, hash);
    await writeFile(path, '[config]\nauth=password-sha256\npassword-sha256=' + 'a'.repeat(64));
    assert.throws(loadConfig, /scrypt/);
  } finally { process.env.FT_CONFIG = old; }
});

test('2.7, 3.6 strict exposure profile and remote PostgreSQL defaults', async t => {
  const old = process.env.FT_CONFIG;
  const file = join(await temp(t), 'public.ini');
  const valid = '[config]\nauth=internal\n[server]\nhost=127.0.0.1\ntrust-proxy=127.0.0.1\nsecure-cookie=true\ncookie-secret=' +
    'a'.repeat(40) + '\n[telegram]\nsite-url=https://example.org\n';
  try {
    process.env.FT_CONFIG = file;
    for (const [from, to] of [['internal', 'none'], ['cookie=true', 'cookie=false'], ['proxy=127.0.0.1', 'proxy=true'],
      ['proxy=127.0.0.1', 'proxy=0.0.0.0/0'], ['https://example.org', ''], ['https://example.org', 'https://a@example.org']] as const) {
      await writeFile(file, valid.replace(from, to));
      assert.throws(loadConfig);
    }
    await writeFile(file, valid + '[project-db]\nenabled=true\nhost=db.example.org\npassword=synthetic\n');
    const d = loadConfig().projectDb;
    assert.equal(d.sslmode, 'verify-full');
    assert.throws(() => clientConfig(d, false));
    assert.throws(() => clientConfig({ ...d, sslmode: 'prefer' }, true));
  } finally { process.env.FT_CONFIG = old; }
});

test('3.6 verify-full checks the certificate chain and host name', {
  skip: spawnSync('openssl', ['version'], { windowsHide: true }).status !== 0 && 'OpenSSL required',
}, async t => {
  const dir = await temp(t);
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=db.example.org',
    '-addext', 'subjectAltName=DNS:db.example.org', '-days', '1', '-keyout', key, '-out', cert], { stdio: 'pipe', windowsHide: true });
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, socket => socket.end());
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const check = (host: string, ca?: string) => new Promise<void>((ok, fail) => {
    const db: DbConfig = { ...loadConfig().projectDb, sslmode: 'verify-full', sslrootcert: ca, host };
    const options = clientConfig(db, true).ssl as ConnectionOptions;
    const socket = connect({ ...options, host: '127.0.0.1', port: addr.port, servername: host }, () => { socket.end(); ok(); });
    socket.once('error', fail);
  });
  await check('db.example.org', cert);
  await assert.rejects(check('other.example.org', cert), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  await assert.rejects(check('db.example.org'), /self.signed|certificate/i);
});

test('2.4, 2.6 real tRPC confirmation is owner-only and tied to a fixed recipient; logout voids the cookie', async t => {
  const d = memory(t);
  const { router } = await import('../src/trpc.ts');
  const { authRouter } = await import('../src/routers/auth.ts');
  const { dossiersRouter } = await import('../src/routers/dossiers.ts');
  const { resolveRecipient } = await import('../src/notify/share.ts');
  const owner = (await d.users.upsertByTgId({ tgId: '81011', displayName: 'Owner' })).id;
  const first = (await d.users.upsertByTgId({ tgId: '81022', displayName: 'First', username: 'account' })).id;
  const obj = await d.dossiers.create({ ownerId: owner, title: 'Shared', kind: 'person', summaryMd: '' });
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie, { secret: newId() });
  registerSameOriginGuard(app);
  const api = router({ auth: authRouter, resolveRecipient, dossiers: dossiersRouter });
  await app.register(fastifyTRPCPlugin, { prefix: '/trpc', trpcOptions: { router: api, createContext: makeCreateContext(d) } });
  const session = async (user: string) => app.signCookie(await d.sessions.create(user, 60000));
  const sid = await session(owner);
  const post = (url: string, payload: object, token = sid) => app.inject({ method: 'POST', url: '/trpc/' + url,
    cookies: { [config.sessionCookie]: token }, headers: { host: 'localhost', origin: 'http://localhost' }, payload });
  const lookup = { target: '@account', kind: 'dossier', id: obj.id };
  assert.equal((await post('resolveRecipient', lookup, await session(first))).statusCode, 404);
  const resolved = await post('resolveRecipient', lookup);
  assert.deepEqual(resolved.json().result.data, { displayName: 'First', id: first, suffix: '1022' });
  const request = { id: obj.id, target: lookup.target, role: 'viewer' };
  assert.equal((await post('dossiers.share', request)).statusCode, 400);
  await d.users.upsertByTgId({ tgId: '81033', displayName: 'Second', username: 'account' });
  assert.equal((await post('dossiers.share', { ...request, recipientId: first })).statusCode, 409);
  assert.equal((await d.dossiers.get(obj.id))!.shares.length, 0);
  const logout = await post('auth.logout', {});
  assert.equal(logout.statusCode, 200);
  assert.equal(logout.headers['clear-site-data'], '"cache"');
  assert.equal((await post('resolveRecipient', lookup)).statusCode, 401);
});

test('2.7 full browser origin required on mutations, exemptions are scoped', async t => {
  const app = Fastify();
  t.after(() => app.close());
  registerSameOriginGuard(app);
  for (const path of ['/trpc/test', '/worker/v1/test']) app.post(path, async () => 'ok');
  const post = async (headers: Record<string, string>, path = '/trpc/test') =>
    (await app.inject({ method: 'POST', url: path, headers: { host: 'localhost:8080', ...headers } })).statusCode;
  assert.equal(await post({}), 403);
  assert.equal(await post({ 'sec-fetch-site': 'same-origin' }), 403);
  assert.equal(await post({ origin: 'https://localhost:8080' }), 403);
  assert.equal(await post({ origin: 'http://localhost:8081' }), 403);
  assert.equal(await post({ origin: 'http://localhost:8080', 'sec-fetch-site': 'same-site' }), 403);
  assert.equal(await post({ origin: 'http://localhost:8080' }), 200);
  assert.equal(await post({}, '/worker/v1/test'), 200);
  assert.equal(await post({ cookie: 'example=1' }, '/worker/v1/test'), 403);
  const req = { method: 'POST', headers: { origin: 'https://example.org', host: 'reverse-proxy' } } as FastifyRequest;
  assert.equal(crossSiteReason(req, 'https://example.org'), null);
  assert.ok(crossSiteReason(req, 'http://example.org'));
});

test('2.5, 2.8, 3.4 proxy templates omit request data, enforce CSP and stream media on both levels', async () => {
  const read = (name: string) => readFile(resolve('deploy/nginx/' + name), 'utf8');
  const logging = await read('foottracker-logging.conf');
  const format = logging.match(/log_format ft_safe '([^']+)'/)![1];
  assert.equal(format, '$request_id $ft_route $status $request_time');
  for (const file of ['foottracker', 'hypervisor', 'waczplayer']) {
    const src = await read(file + '.conf.example');
    const blocks = src.match(/^server \{/gm)!.length;
    assert.equal(src.match(/^\s*access_log .* ft_safe;/gm)?.length, blocks);
    assert.equal(src.match(/^\s*error_log \/dev\/null crit;/gm)?.length, blocks);
    if (file === 'waczplayer') continue;
    const route = src.match(/location \/user-files\/ \{([^}]+)\}/)![1]!;
    // Готовый WACZ до 1 ГБ (WACZ_ATTACH_MAX_BYTES) — на обоих уровнях, иначе nginx отказывает раньше приложения.
    assert.match(route, /client_max_body_size\s+1025m;/);
    // Гипервизор ведёт в nginx LXC, только LXC — в само приложение (на проде /user-files/ гипервизора указывал на :3001 — 502).
    assert.match(route, file === 'hypervisor' ? /proxy_pass\s+http:\/\/<IP LXC>:8080;/ : /proxy_pass\s+http:\/\/127\.0\.0\.1:3001;/);
    assert.match(route, /proxy_request_buffering\s+off;/);
    assert.match(src, /location \/trpc\/ \{[^}]*client_max_body_size\s+16m;/);
  }
  const headers = await read('foottracker-security.conf');
  assert.match(headers, /add_header Content-Security-Policy "/);
  assert.match(headers, /frame-src [^;]*drive.google.com [^;]*waczplayer.dsstalker.online blob:/);
  assert.match(headers, /worker-src 'self' blob:/);
});

test('2.8 separate link, media, frame and capture policies. PDF only accepts original SVG glyphs', () => {
  assert.ok(HttpUrl.safeParse('http://example.org/a').success);
  assert.ok(mediaUrlOk('https://example.org/image'));
  assert.ok(mediaUrlOk(serverMediaUrl(newId(), newId())));
  for (const url of ['http://example.org', 'file:///tmp/a', '/other', '//example.org', 'data:text/plain,a', 'https://u@example.org', ' https://example.org']) {
    assert.ok(!mediaUrlOk(url), url);
  }
  const item = { id: newId(), mediaId: newId(), createdAt: new Date().toISOString(), position: 0, type: 'media', url: 'https://example.org/a' };
  assert.ok(MediaItem.safeParse({ ...item, embedUrl: 'https://drive.google.com/file/d/abcdefghij/preview' }).success);
  assert.ok(!MediaItem.safeParse({ ...item, embedUrl: 'https://example.org/preview' }).success);
  assert.ok(pdfGlyph(GLYPHS[0]!.url));
  assert.equal(pdfGlyph('data:image/svg+xml;base64,' + Buffer.from('<svg><image/></svg>').toString('base64')), null);
  for (const url of ['http://localhost.', 'http://127.0.0.1', 'https://[::1]', 'https://10.1.1.1']) assert.throws(() => checkCaptureUrl(url));
  checkCaptureUrl('https://example.org');
});

test('2.8 XLSX keeps cell text literal and escapes XML in the finished ZIP', async () => {
  const bytes = await writeXlsx([{ name: 'test', cols: [12], rows: [[{ v: '=1+1 <x> & test' }]] }], { title: 'test', creator: 'test' });
  const reader = new ZipReader(new Uint8ArrayReader(bytes));
  try {
    const file = (await reader.getEntries()).find(e => e.filename === 'xl/worksheets/sheet1.xml');
    assert.ok(file && !file.directory);
    const xml = await file.getData(new TextWriter());
    assert.match(xml, /t="inlineStr"/);
    assert.match(xml, /=1\+1 &lt;x&gt; &amp; test/);
    assert.doesNotMatch(xml, /<f[ >]/);
  } finally { await reader.close(); }
});

test('3.7 HTTP drain waits for a pending save, then closes the DB and bounds shutdown time', async () => {
  const app = Fastify();
  const entered = Promise.withResolvers<void>(), saved = Promise.withResolvers<void>();
  const events: string[] = [];
  app.post('/save', async () => { entered.resolve(); await saved.promise; events.push('saved'); return 'ok'; });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = fetch(address + '/save', { method: 'POST' }).then(async r => { await r.text(); return r.status; });
  await entered.promise;
  const stop = shutdown({
    http: () => closeHttp(app), tasks: async () => {}, archives: async () => { events.push('archives'); },
    activity: async () => { events.push('activity'); }, database: async () => { events.push('database'); },
  });
  await new Promise(ok => setTimeout(ok, 10));
  assert.deepEqual(events, []);
  saved.resolve();
  assert.equal(await request, 200);
  await stop;
  assert.deepEqual(events, ['saved', 'archives', 'activity', 'database']);
  const noop = async () => {};
  await assert.rejects(shutdown({ http: () => new Promise(() => {}), tasks: noop, archives: noop, activity: noop, database: noop }, 5), /SHUTDOWN_TIMEOUT/);
});

test('3.7 runner waits for the pending claim, never starts it and releases its lease', async t => {
  const d = memory(t);
  const pending = Promise.withResolvers<Awaited<ReturnType<Deps['tasks']['claim']>>>();
  const seen: string[] = [];
  d.tasks.claim = () => pending.promise;
  d.tasks.release = async runner => { seen.push(runner); };
  const runner = new Runner(d, [{ kind: 'test', run: async () => { throw new Error('late execution'); } }], () => {});
  const tick = runner.tick();
  const stop = runner.stop();
  await new Promise(ok => setImmediate(ok));
  assert.deepEqual(seen, []);
  pending.resolve([{ id: newId(), kind: 'test' } as never]);
  await Promise.all([tick, stop]);
  assert.deepEqual(seen, [runner.id]);
});

test('3.5, 2.4, 3.4 file storage independent of capture, no cached private responses, upload boundaries', async t => {
  const d = memory(t);
  const owner = (await d.users.upsertByTgId({ tgId: '33333', displayName: 'owner' })).id;
  d.soloUserId = owner;
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie, { secret: newId() });
  registerSameOriginGuard(app);
  registerUserFiles(app, d);
  await app.register(fastifyTRPCPlugin, { prefix: '/trpc', trpcOptions: { router: adminRouter, createContext: makeCreateContext(d) } });
  const sid = await d.sessions.create(owner, 60_000);
  const cookies = { [config.sessionCookie]: app.signCookie(sid) };
  const check = async (enabled: boolean) => {
    for (const capture of [null, {}]) {
      d.siteArchive = capture as Deps['siteArchive'];
      const res = await app.inject({ url: '/trpc/config', cookies });
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['cache-control']), /no-store/);
      assert.equal(res.json().result.data.archiveStore, enabled);
    }
  };
  await check(false);
  await initArchiveStore(d, await temp(t), () => {});
  await check(true);
  const obj = await d.dossiers.create({ ownerId: owner, title: 'Files', summaryMd: '', kind: 'person' });
  await d.archiveStore.setQuota([owner], 80 * 1024 ** 2, owner);
  let path = '';
  for (const size of [16 * 1024 ** 2, 17 * 1024 ** 2, SERVER_MEDIA_MAX_BYTES, SERVER_MEDIA_MAX_BYTES + 1]) {
    const payload = Buffer.alloc(size);
    payload.write('%PDF-1.7');
    const res = await app.inject({ method: 'POST', url: '/user-files/media/' + obj.id, cookies, payload,
      headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/pdf', 'content-length': String(size) } });
    assert.equal(res.statusCode, size > SERVER_MEDIA_MAX_BYTES ? 413 : 200, res.body.slice(0, 128));
    if (!path) path = res.json().url;
  }
  const response = await app.inject({ url: path, cookies });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'private, no-store');
  await d.sessions.delete(sid);
  assert.equal((await app.inject({ url: path, cookies })).statusCode, 401);
  const other = (await d.users.upsertByTgId({ tgId: '44444', displayName: 'other' })).id;
  const otherCookies = { [config.sessionCookie]: app.signCookie(await d.sessions.create(other, 60_000)) };
  const conditional = () => app.inject({ url: path, cookies: otherCookies, headers: { 'if-none-match': String(response.headers.etag) } });
  assert.equal((await conditional()).statusCode, 404);
  const visible = await d.dossiers.setShares(obj.id, [{ userId: other, role: 'viewer', displayName: 'other' }], owner, obj.version, true);
  assert.equal((await conditional()).statusCode, 304);
  await d.dossiers.setShares(obj.id, [], owner, visible.version, false);
  assert.equal((await conditional()).statusCode, 404);
});

test('3.2, 3.3 FTX round trip, loss preview, zero quota and failed uploads never leave oversized data', async t => {
  const d = memory(t);
  const root = await temp(t);
  await initArchiveStore(d, root, () => {});
  const makeUser = async (tgId: string) => (await d.users.upsertByTgId({ tgId, displayName: tgId })).id;
  const owner = await makeUser('55555'), viewer = await makeUser('66666');
  const source = await d.dossiers.create({ ownerId: owner, title: 'Source', kind: 'person', summaryMd: '' });
  const target = await d.dossiers.create({ ownerId: viewer, title: 'Target', kind: 'person', summaryMd: '', uid: source.uid });
  const now = new Date().toISOString();
  await d.dossiers.addItems(target.id, [{ id: newId(), type: 'link', url: 'https://example.org/doc', platform: 'web', position: 0,
    createdAt: now, archives: [{ id: newId(), by: viewer, at: now, storage: 'server', files: [
      { format: 'pdf', name: 'existing.pdf', size: 7, sha256: '0'.repeat(64), storeId: newId() },
    ] }] }], viewer);
  const bytes = Buffer.alloc(1024 ** 2 + 1);
  bytes.write('%PDF-1.7');
  const media = { id: newId(), mediaId: newId(), type: 'media' as const, position: 0, createdAt: now,
    url: 'data:application/pdf;base64,' + bytes.toString('base64') };
  const obj = await d.dossiers.addItems(source.id, [media], owner);
  const req = { id: obj.id, author: '', note: '', password: '', options: { editable: true } };
  const zip = await exportDossier(d, owner, obj, req);
  const pkg = await readPackage(Buffer.from(zip.data, 'base64'), '');
  const plan = await previewPackage(d, viewer, pkg);
  assert.deepEqual(plan.preview.removedArchives.map(a => a.files), [['existing.pdf']]);
  assert.equal(plan.preview.mediaBytes, bytes.length);
  await assert.rejects(applyPackage(d, viewer, pkg, plan), /STORE_DENIED/);
  assert.equal((await d.dossiers.get(target.id))!.title, 'Target');
  let read = false;
  const body = new Readable({ read() { read = true; this.push(null); } });
  await assert.rejects(storeMedia(d, viewer, { dossierId: target.id }, body, 100), /STORE_DENIED/);
  assert.equal(read, false);
  await d.archiveStore.setQuota([viewer], 4 * 1024 ** 2, owner);
  await assert.rejects(storeMedia(d, viewer, { dossierId: target.id }, Readable.from([bytes]), bytes.length + 1), /MEDIA_SIZE/);
  assert.equal((await d.archiveStore.usage(viewer)).used, 0);
  await applyPackage(d, viewer, pkg, plan);
  assert.equal((await d.archiveStore.usage(viewer)).used, bytes.length);
  const items = Array.from({ length: 6 }, (_, i) => ({ ...media, id: newId(), position: i, url: 'data:image/png;base64,' + Buffer.alloc(1024 ** 2).toString('base64') }));
  await assert.rejects(offloadDossierMedia(d, owner, { items, coverMediaUrl: null }, []), /STORE_DENIED/);
  await assert.rejects(readPackage(Buffer.alloc(MAX_IMPORT_BYTES + 1), ''), /FILE_TOO_LARGE/);
  const huge = { ...obj, items: Array.from({ length: 49 }, () => media) };
  await assert.rejects(exportDossier(d, owner, huge, req), /FILE_TOO_LARGE/);
});
