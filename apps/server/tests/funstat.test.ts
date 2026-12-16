import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { funstatClaims, funstatExpired, maskFunstatToken, newId, parseFunstatToken, tgNameProblem } from '@ft/shared';
import type { Deps } from '../src/ports.ts';
import { MemoryFunstatTokens } from '../src/adapters/memory/funstatTokens.ts';
import { PgFunstatTokens } from '../src/adapters/postgres/funstatTokens.ts';
import { userCounts } from '../src/funstat/counts.ts';
import { FunstatError, FunstatPool } from '../src/funstat/pool.ts';
import { cluster } from './cluster.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { adminRouter } = await import('../src/routers/admin.ts');
const { tgUsersByName } = await import('../src/search/tgNames.ts');
const { GatewayError } = await import('../src/ports.ts');

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const jwt = (uid: string, exp = 1_827_602_876) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ uid, exp })}.sig-${uid}`;

/** Фальшивый FunStat: handler отвечает по uid токена; seen — кто и когда пришёл. */
async function setup(t: TestContext, handler: (uid: string, req: IncomingMessage, res: ServerResponse) => void = (_u, _r, res) => ok(res)) {
  const seen: { uid: string; at: number; url: string }[] = [];
  const server = createServer((req, res) => {
    const uid = funstatClaims(String(req.headers.authorization).replace('Bearer ', '')).uid ?? '';
    seen.push({ uid, at: performance.now(), url: req.url! });
    handler(uid, req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const repo = new MemoryFunstatTokens();
  const pool = new FunstatPool(repo, { apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, timeoutMs: 2000 }, () => {});
  const add = (uid: string, rateLimit = 20, extra: { expiresOn?: string; enabled?: boolean } = {}) =>
    repo.create({ id: newId(), token: jwt(uid), note: '', enabled: true, rateLimit, expiresOn: null, ...extra });
  return { seen, repo, pool, add };
}
const ok = (res: ServerResponse, body: unknown = { success: true, tech: { current_ballance: 12.5 }, data: 1 }) =>
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const refuse = (res: ServerResponse, status: number, headers: Record<string, string> = {}, inBody = status) =>
  res.writeHead(status, { 'content-type': 'application/problem+json', ...headers }).end(JSON.stringify({ title: 'No', status: inBody }));
const code = (c: string, status: number | null = null) => (e: unknown) => e instanceof FunstatError && e.code === c && e.status === status;

test('funstat: token parsing, claims and expiry', () => {
  const token = jwt('42');
  assert.equal(parseFunstatToken(`  Bearer ${token}\n`), token);
  for (const bad of ['', 'eyJ.a', `${token} x`, token.slice(3)]) assert.equal(parseFunstatToken(bad), null);
  assert.deepEqual(funstatClaims(token), { uid: '42', expiresOn: '2027-11-30' });
  assert.deepEqual(funstatClaims('eyJa.b.c'), { uid: null, expiresOn: null });
  assert.ok(!maskFunstatToken(token).includes(token.slice(0, 20)));
  const now = Date.parse('2026-12-15T23:59:00Z');
  assert.equal(funstatExpired('2026-12-15', now), false);
  assert.equal(funstatExpired('2026-12-14', now), true);
  assert.equal(funstatExpired(null, now), false);
});

test('funstat: each token keeps its own limit in any one-second window', async (t) => {
  const { pool, add } = await setup(t);
  const fast = await add('fast', 20);
  const slow = await add('slow', 5);
  // Время отправки — из самого пула: приход на сервер дрожит вместе с планировщиком.
  const sent = new Map<string, number[]>([[fast.id, []], [slow.id, []]]);
  const acquire = (pool as unknown as { acquire(o: object): Promise<{ id: string }> }).acquire.bind(pool);
  (pool as unknown as { acquire: unknown }).acquire = async (o: object) => {
    const x = await acquire(o);
    sent.get(x.id)!.push(Date.parse(pool.usage(x.id).lastUsedAt!));
    return x;
  };
  const started = performance.now();
  await Promise.all(Array.from({ length: 70 }, () => pool.get('/api/v1/x')));
  const took = performance.now() - started;
  for (const [id, limit] of [[fast.id, 20], [slow.id, 5]] as const) {
    const at = sent.get(id)!;
    assert.ok(at.length > limit, `${id}: ${at.length}`);
    for (let i = limit; i < at.length; i++) assert.ok(at[i]! - at[i - limit]! >= 1000, `window ${at[i]! - at[i - limit]!}`);
  }
  // 25 запросов в секунду на двоих: 70 — чуть меньше трёх секунд; заметно дольше — лимит не выбирается.
  assert.ok(took > 2000 && took < 4000, `took ${took}`);
});

test('funstat: expired and disabled tokens stay out, limit and state changes act at once', async (t) => {
  const { pool, repo, add, seen } = await setup(t);
  const a = await add('a', 1, { expiresOn: '2020-01-01' });
  await add('b', 20, { enabled: false });
  await assert.rejects(pool.get('/api/v1/x'), code('NO_TOKENS'));
  await repo.update(a.id, { expiresOn: null });
  pool.invalidate();
  await pool.get('/api/v1/x', { id: [1, 2], skip: undefined });
  assert.equal(seen[0]!.url, '/api/v1/x?id=1&id=2');
  assert.equal(pool.usage(a.id).balance, 12.5);
  await assert.rejects(pool.get('/api/v1/x', {}, { maxWaitMs: 50 }), code('BUSY'));
});

test('funstat: 401 retires the token and moves the request to another one', async (t) => {
  const { pool, repo, add } = await setup(t, (uid, _req, res) => (uid === 'dead' ? refuse(res, 401) : ok(res)));
  const dead = await add('dead');
  const good = await add('good');
  for (let i = 0; i < 4; i++) assert.equal((await pool.get('/api/v1/x')).tokenId, good.id);
  assert.equal((await repo.get(dead.id))!.checkState, 'invalid');
  assert.equal(pool.usage(dead.id).requests, 1);
  await repo.remove(good.id);
  pool.forget(good.id);
  await assert.rejects(pool.get('/api/v1/x'), code('NO_TOKENS'));
});

test('funstat: 429 pauses the token, 403 (also inside another status) is retried, a lost answer is not', async (t) => {
  let n = 0;
  let mode = '429';
  const { pool, add, seen } = await setup(t, (_uid, _req, res) => {
    if (mode === 'drop') return void res.destroy();
    if (mode === '500') return void refuse(res, 500);
    if (n++ > 0) return void ok(res, 7);
    if (mode === '429') refuse(res, 429, { 'retry-after': '1' });
    else refuse(res, 500, {}, 403);
  });
  await add('a');
  for (mode of ['429', '403']) {
    n = 0;
    const started = performance.now();
    assert.equal((await pool.get('/api/v1/x')).body, 7);
    assert.ok(performance.now() - started >= 950, mode);
  }
  for (const [m, check] of [['drop', code('NET')], ['500', code('API', 500)]] as const) {
    mode = m;
    const before = seen.length;
    await assert.rejects(pool.get('/api/v1/x'), check);
    assert.equal(seen.length, before + 1, m);
  }
});

test('funstat: checking a paused token does not hold up requests that have a free token', async (t) => {
  const { pool, add, seen } = await setup(t, (uid, _req, res) => (uid === '1' && seen.filter((s) => s.uid === '1').length === 1 ? refuse(res, 429, { 'retry-after': '1' }) : ok(res)));
  const paused = await add('1');
  await add('2');
  await pool.get('/first');
  if (!pool.usage(paused.id).pausedUntil) await pool.get('/second');
  assert.ok(pool.usage(paused.id).pausedUntil);
  const started = performance.now();
  const check = pool.check(paused);
  for (let i = 0; i < 3; i++) await pool.get('/free');
  assert.ok(performance.now() - started < 700, 'requests did not wait for the paused token');
  assert.equal((await check).state, 'ok');
  assert.ok(performance.now() - started > 700, 'the check did wait');
});

test('funstat: a check of a token paused for long answers at once', async (t) => {
  const { pool, add } = await setup(t, (_u, _r, res) => refuse(res, 429, { 'retry-after': '600' }));
  const token = await add('1');
  await assert.rejects(pool.get('/x', {}, { maxWaitMs: 200 }));
  const started = performance.now();
  assert.deepEqual([(await pool.check(token)).code, performance.now() - started < 500], [429, true]);
});

test('funstat: a cancelled waiter leaves the queue without breaking the order or the limit', async (t) => {
  const { pool, add, seen } = await setup(t);
  await add('a', 2);
  const stop = new AbortController();
  const first = pool.get('/api/v1/1');
  const waiting = [pool.get('/api/v1/2'), pool.get('/api/v1/3', {}, { signal: stop.signal }), pool.get('/api/v1/4')];
  const cancelled = assert.rejects(waiting[1]!, /stopped/);
  stop.abort(new Error('stopped'));
  await Promise.all([first, waiting[0], cancelled, waiting[2]]);
  assert.deepEqual(seen.map((s) => s.url.at(-1)), ['1', '2', '4']);
});

test('funstat: admin procedures never return the token and are closed to others', async (t) => {
  const { pool, repo } = await setup(t, (uid, _req, res) => (uid === 'dead' ? refuse(res, 401) : ok(res)));
  const deps = {
    funstat: pool, funstatTokens: repo, soloUserId: null, activity: null,
    bot: { getAccess: async () => ({ active: true }) }, users: { isAdmin: async (id: string) => id === 'admin' },
  } as unknown as Deps;
  const caller = (id: string) => adminRouter.createCaller({ deps, user: { id, settings: {} }, sessionId: 's', ip: 'test' } as never).funstatTokens;
  await assert.rejects(caller('other').list(), { code: 'NOT_FOUND' });
  const api = caller('admin');
  const token = jwt('7');
  const row = await api.create({ token });
  assert.equal(row.rateLimit, 20);
  assert.equal(row.checkState, 'ok');
  assert.equal(row.uid, '7');
  assert.ok(!JSON.stringify(await api.list()).includes(token));
  await assert.rejects(api.create({ token }));
  await assert.rejects(api.create({ token: 'nope' }));
  await assert.rejects(api.update({ id: row.id, rateLimit: 0 }));
  await assert.rejects(api.update({ id: row.id, expiresOn: '2026-02-30' }));
  assert.equal((await api.update({ id: row.id, rateLimit: 7, expiresOn: '2027-01-31' })).expiresOn, '2027-01-31');
  assert.equal((await api.update({ id: row.id, note: 'x' })).expiresOn, '2027-01-31');
  assert.equal((await api.update({ id: row.id, expiresOn: null })).expiresOn, null);
  assert.equal((await api.update({ id: row.id, token: jwt('dead') })).checkState, 'invalid');
  await api.remove({ id: row.id });
  assert.equal((await api.list()).length, 0);
});

test('funstat: PostgreSQL token store', { skip: !process.env.FT_TEST_PG_BIN ? 'Set FT_TEST_PG_BIN to a PostgreSQL 18 bin directory' : false }, async () => {
  const db = await cluster(process.env.FT_TEST_PG_BIN!);
  try {
    const repo = new PgFunstatTokens(db.pool);
    const user = newId();
    await db.pool.query(`INSERT INTO users (id, tg_id, display_name) VALUES ($1, 1, 'x')`, [user]);
    const t = await repo.create({ id: newId(), token: jwt('1'), note: 'n', enabled: true, rateLimit: 20, expiresOn: '2027-01-31' }, user);
    assert.equal(t.expiresOn, '2027-01-31');
    await assert.rejects(repo.create({ ...t, id: newId() }, user), /FUNSTAT_TOKEN_EXISTS/);
    assert.equal((await repo.setCheck(t.id, t.token, { state: 'ok', code: null, error: null }))!.checkState, 'ok');
    assert.equal(await repo.setCheck(t.id, 'other', { state: 'ok', code: null, error: null }), null);
    assert.deepEqual([(await repo.update(t.id, { rateLimit: 5 }))!].map((x) => [x.rateLimit, x.expiresOn, x.checkState]), [[5, '2027-01-31', 'ok']]);
    assert.equal((await repo.update(t.id, { expiresOn: null }))!.expiresOn, null);
    assert.equal((await repo.update(t.id, { token: jwt('2') }))!.checkState, null);
    assert.equal(await repo.remove(t.id), true);
    assert.equal((await repo.list()).length, 0);
  } finally {
    await db.close();
  }
});

test('funstat: user counts are cached for an hour, errors are not', async (t) => {
  let broken = false;
  const { pool, add, seen } = await setup(t, (_u, req, res) => (broken ? refuse(res, 500) : ok(res, req.url!.includes('groups_count') ? 14 : 241)));
  let now = 0;
  const counts = userCounts(3_600_000, () => now);
  assert.equal(await counts(pool, '1'), null);
  await add('a');
  pool.invalidate();
  const both = await Promise.all([counts(pool, '1'), counts(pool, '1')]);
  assert.deepEqual(both, [{ messages: 241, groups: 14 }, { messages: 241, groups: 14 }]);
  now = 3_599_999;
  await counts(pool, '1');
  assert.deepEqual(seen.map((s) => s.url).sort(), ['/api/v1/users/1/groups_count?onlyMsg=true', '/api/v1/users/1/messages_count']);
  now = 3_600_001;
  broken = true;
  await assert.rejects(counts(pool, '1'), code('API', 500));
  broken = false;
  assert.deepEqual(await counts(pool, '1'), { messages: 241, groups: 14 });
});

test('telegram users by name: gateway and FunStat merged by ID, a failed source does not hide the other', async (t) => {
  let reply: (res: ServerResponse) => unknown = (res) => ok(res, {
    success: true, tech: {},
    data: { total: 3, isLastPage: false, data: [
      { id: 2, first_name: 'Иван', last_name: 'Петров ', userName: '@ivan', is_bot: false },
      { id: 3, first_name: 'Иван', last_name: null, userName: null, is_bot: true },
    ] },
  });
  const { pool, add, seen } = await setup(t, (_u, _req, res) => void reply(res));
  let base = async () => ({ users: [{ id: '1', name: 'Иван Петров' }, { id: '2', name: 'иван-петров' }], truncated: false });
  const deps = { gateway: { tgUsersByName: () => base() }, funstat: pool };
  const run = async (ms?: number) => {
    const r = await tgUsersByName(deps, 'tok', 'Иван Петров', ms);
    return 'error' in r ? r.error : r.result.job;
  };
  const only = await run();
  assert.ok(typeof only === 'object' && only.sources.funstat === null && only.users.length === 2, 'без токенов FunStat не опрашивается');
  assert.equal(seen.length, 0);

  await add('a');
  pool.invalidate();
  assert.deepEqual(await run(), {
    users: [
      { id: '1', names: ['Иван Петров'], in: ['base'] },
      { id: '2', names: ['иван-петров', 'Иван Петров'], nik: 'ivan', in: ['base', 'funstat'] },
      { id: '3', names: ['Иван'], bot: true, in: ['funstat'] },
    ],
    sources: { base: { found: 2 }, funstat: { found: 2, truncated: true } },
  });
  const url = new URL(seen[0]!.url, 'http://x');
  assert.equal(url.pathname, '/api/v1/users/name_usage');
  assert.deepEqual(Object.fromEntries(url.searchParams), { name: 'Иван Петров', page: '1', pageSize: '100' });

  const good = reply;
  for (const [answer, error] of [
    [(res: ServerResponse) => refuse(res, 500), 'FUNSTAT_API'],
    [(res: ServerResponse) => ok(res, { success: true, tech: {}, data: { data: [{ id: 'x' }] } }), 'FUNSTAT_PARSE'],
    [() => {}, 'FUNSTAT_TIMEOUT'],
  ] as const) {
    reply = answer;
    const r = await run(300);
    assert.ok(typeof r === 'object');
    assert.deepEqual(r.sources, { base: { found: 2 }, funstat: { found: 0, error } });
  }
  base = async () => { throw new GatewayError('шлюз лежит'); };
  assert.equal(await run(300), 'шлюз лежит');
  reply = (res) => ok(res, { success: true, tech: {} });
  assert.deepEqual(await run(), { users: [], sources: { base: { found: 0, error: 'шлюз лежит' }, funstat: { found: 0 } } });
  reply = good;
  const r = await run();
  assert.ok(typeof r === 'object' && r.users.length === 2);
  base = async () => { throw new TypeError('bug'); };
  await assert.rejects(run(), TypeError);
});

test('telegram display name: separators alone are refused', () => {
  for (const bad of ['', ' ', '.', '-(.,)#']) assert.ok(tgNameProblem(bad));
  for (const good of ['Иван', 'J', '🔥', '李']) assert.equal(tgNameProblem(good), null);
});
