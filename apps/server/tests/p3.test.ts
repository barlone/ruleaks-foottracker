import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { newId, type Access } from '@ft/shared';
import { localInstance, projectInstance } from '../src/instance.ts';
import { TempFiles } from '../src/archive/temp.ts';
import { initArchiveStore, stopArchiveStore } from '../src/archive/store.ts';
import { TtlCache } from '../src/ttl-cache.ts';
import { Conflict, type Deps } from '../src/ports.ts';
import { PgWorkerPairings } from '../src/adapters/worker-pairings.ts';
import { PgWorkers } from '../src/adapters/postgres/workers.ts';
import { PgArchiveStore } from '../src/adapters/postgres/archiveStore.ts';
import { PgUsers } from '../src/adapters/postgres/users.ts';
import { PgDossiers } from '../src/adapters/postgres/dossiers.ts';
import { PgInvestigations } from '../src/adapters/postgres/investigations.ts';
import { PgRelations } from '../src/adapters/postgres/relations.ts';
import { PgUploads } from '../src/adapters/postgres/uploads.ts';
import { TransientSearches } from '../src/adapters/postgres/transient-searches.ts';
import { exportDossier } from '../src/export/build.ts';
import { cluster } from './cluster.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { loadAccess } = await import('../src/trpc.ts');
const { pgAtomic } = await import('../src/deps.ts');

test('3.8 bounded cache evicts old keys, reading does not extend TTL, sweep works without a lookup', () => {
  let now = 0;
  const cache = new TtlCache<number>(100, 3, () => now);
  for (let i = 0; i < 10000; i++) cache.set(String(i), i);
  assert.equal(cache.size, 3);
  assert.equal(cache.get('9996'), undefined);
  now = 99;
  assert.equal(cache.get('9999'), 9999);
  cache.set('9997', 2);
  now = 100;
  cache.sweep();
  assert.equal(cache.size, 1);
  assert.equal(cache.get('9997'), 2);
  now = 199;
  assert.equal(cache.get('9997'), undefined);
  assert.equal(cache.size, 0);
});

test('3.8 fresh permission check takes precedence over a slow old response and other bridges', async () => {
  const old = Promise.withResolvers<Access>();
  const allowed = { active: true } as Access;
  const denied = { active: false } as Access;
  let calls = 0;
  const d = { bot: { getAccess: async () => ++calls === 1 ? old.promise : denied } } as unknown as Deps;
  const slow = loadAccess(d, '123');
  assert.equal(await loadAccess(d, '123', true), denied);
  old.resolve(allowed);
  await slow;
  assert.equal(await loadAccess(d, '123'), denied);
  assert.equal(calls, 2);
  assert.equal(await loadAccess({ bot: { getAccess: async () => allowed } } as unknown as Deps, '123'), allowed);
});

test('3.8 local instance lock survives contention and releases on shutdown', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p3-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'project.instance');
  const close = localInstance(path);
  try { assert.throws(() => localInstance(path), /уже запущен/); } finally { close(); }
  localInstance(path)();
});

test('3.8 only expired leases and old parts are reclaimed, including legacy files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p3-temp-'));
  const a = new TempFiles(dir);
  const b = new TempFiles(dir);
  t.after(async () => { a.stop(); b.stop(); await rm(dir, { recursive: true, force: true }); });
  await a.start();
  await b.start();
  const id = newId();
  assert.notEqual(a.part(id), b.part(id));
  assert.throws(() => b.part(id, '..'));
  const past = new Date(Date.now() - 7200_000);
  const cutoff = new Date(Date.now() - 3600_000);
  for (const path of [a.part(id), b.part(id), b.part(id, null)]) {
    await writeFile(path, 'data');
    await utimes(path, past, past);
  }
  await b.sweep(cutoff);
  await assert.rejects(readFile(b.part(id, null)), { code: 'ENOENT' });
  assert.equal(await readFile(a.part(id), 'utf8'), 'data');
  a.stop();
  const recentId = newId();
  const recent = a.part(recentId);
  await writeFile(recent, 'fresh');
  await utimes(join(dir, a.owner), past, past);
  assert.equal(await b.abandoned(recentId, a.owner, cutoff), false);
  assert.equal(await b.abandoned(id, a.owner, cutoff), true);
  await b.sweep(cutoff);
  await assert.rejects(readFile(a.part(id)), { code: 'ENOENT' });
  assert.equal(await readFile(b.part(id), 'utf8'), 'data');
  assert.equal(await readFile(recent, 'utf8'), 'fresh');
});

test('3.8 PostgreSQL shared state', {
  skip: process.env.FT_TEST_PG_BIN ? false : 'Set FT_TEST_PG_BIN for PostgreSQL integration',
}, async t => {
  const { pool, close, client } = await cluster(process.env.FT_TEST_PG_BIN!);
  t.after(close);
  const d = {
    users: new PgUsers(pool), archiveStore: new PgArchiveStore(pool), atomic: pgAtomic(pool),
    dossiers: new PgDossiers(pool), investigations: new PgInvestigations(pool), relations: new PgRelations(pool),
  } as unknown as Deps;
  const user = async (tgId: string) => (await d.users.upsertByTgId({ tgId, displayName: 'Tester', username: null })).id;
  const owner = await user('80000001');
  const other = await user('80000002');

  await t.test('only one server per database, explicit release and loss notification', async () => {
    let losses = 0;
    const open = async () => {
      const c = client();
      await c.connect();
      return { c, release: await projectInstance(c, () => { losses++; }) };
    };
    const first = await open();
    try { await assert.rejects(open(), /уже запущен/); } finally { await first.release(); }
    assert.equal(losses, 0);
    const second = await open();
    await second.c.end();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(losses, 1);
  });

  await t.test('pairings rotate independently, expire and have one consumer across repositories', async () => {
    const a = new PgWorkerPairings(pool);
    const b = new PgWorkerPairings(pool);
    const p = { createdBy: owner, ownerId: owner };
    const old = await a.create(p);
    const shared = await a.create({ ...p, ownerId: null });
    const next = await b.create(p);
    assert.equal(await a.consume(old.code), null);
    const r = await Promise.all([a.consume(next.code), b.consume(next.code.toLowerCase())]);
    assert.deepEqual(r.filter(Boolean), [p]);
    assert.deepEqual(await b.consume(shared.code), { ...p, ownerId: null });
    const expired = await a.create(p);
    await pool.query('UPDATE worker_pairings SET expires_at=now()');
    assert.equal(await b.consume(expired.code), null);
  });

  await t.test('wireguard: entry keys take a free address, one consumer; tunnel addresses and keys are unique', async () => {
    const a = new PgWorkerPairings(pool);
    const p = { createdBy: owner, ownerId: owner };
    const key = (n: number) => Buffer.alloc(32, n).toString('base64');
    const first = await a.createEntry(p, { key: key(1), code: 'c1', candidates: ['10.78.255.7', '10.78.255.8'] });
    assert.equal(first.ip, '10.78.255.7');
    // Другой пользователь получает следующий свободный адрес; своё приглашение заменяется.
    const second = await a.createEntry({ createdBy: other, ownerId: other }, { key: key(2), code: 'c2', candidates: ['10.78.255.7', '10.78.255.8'] });
    assert.equal(second.ip, '10.78.255.8');
    const again = await a.createEntry(p, { key: key(3), code: 'c3', candidates: ['10.78.255.7'] });
    assert.equal(again.ip, '10.78.255.7');
    assert.deepEqual((await a.entries()).map((e) => e.publicKey).sort(), [key(2), key(3)].sort());
    assert.equal(await a.consume('ANY-CODE-HERE'), null);
    // Код прежнего приглашения с того же адреса не подходит и новое не гасит.
    assert.equal(await a.consumeEntry('10.78.255.7', 'c1'), null);
    const r = await Promise.all([a.consumeEntry('10.78.255.7', 'c3'), new PgWorkerPairings(pool).consumeEntry('10.78.255.7', 'c3')]);
    assert.deepEqual(r.filter(Boolean), [{ ...p, entryKey: key(3) }]);
    assert.equal(await a.consumeEntry('not an ip', 'c3'), null);

    const w = new PgWorkers(pool);
    const made = await w.create({ id: newId(), ownerId: owner, name: 'wg', secretHash: '0'.repeat(64), createdBy: owner, wgPublicKey: key(4), tunnelIp: '10.78.3.4' });
    assert.equal(made.tunnelIp, '10.78.3.4');
    assert.equal((await w.byTunnelIp('10.78.3.4'))?.id, made.id);
    assert.equal(await w.byTunnelIp('nonsense'), null);
    await assert.rejects(w.create({ id: newId(), ownerId: owner, name: 'x', secretHash: '0'.repeat(64), createdBy: owner, wgPublicKey: key(5), tunnelIp: '10.78.3.4' }), new Conflict('TUNNEL_IP'));
    await assert.rejects(w.create({ id: newId(), ownerId: owner, name: 'x', secretHash: '0'.repeat(64), createdBy: owner, wgPublicKey: key(4), tunnelIp: '10.78.3.5' }), new Conflict('WG_KEY'));
    await w.revoke(made.id);
    assert.equal(await w.byTunnelIp('10.78.3.4'), null);
    assert.deepEqual(await w.wgPeers(60_000), [{ publicKey: key(4), ip: '10.78.3.4' }]);
    // Тот же ключ после отзыва можно привязать снова — пир один, действующий.
    await w.create({ id: newId(), ownerId: owner, name: 'wg2', secretHash: '0'.repeat(64), createdBy: owner, wgPublicKey: key(4), tunnelIp: '10.78.3.6' });
    assert.deepEqual(await w.wgPeers(60_000), [{ publicKey: key(4), ip: '10.78.3.6' }]);
    assert.deepEqual(await w.wgPeers(0), [{ publicKey: key(4), ip: '10.78.3.6' }]);
  });

  await t.test('startup skips active reservations and rechecks a stale row before deleting', async t => {
    const root = await mkdtemp(join(tmpdir(), 'p3-pg-store-'));
    const a = new TempFiles(join(root, 'tmp'));
    t.after(async () => { stopArchiveStore(); a.stop(); await rm(root, { recursive: true, force: true }); });
    await a.start();
    await d.archiveStore.setQuota([owner], 1000, owner);
    const row = {
      id: newId(), tempOwner: a.owner, ownerId: owner, kind: 'media' as const, itemId: null, dossierId: newId(),
      archiveId: null, size: 4, format: 'upload', mime: null, sha256: '0'.repeat(64),
    };
    const second = { ...row, id: newId(), itemId: newId() };
    await d.archiveStore.reserve([row, second]);
    await pool.query("UPDATE archive_store_files SET created_at=now()-interval '2 hours'");
    const past = new Date(Date.now() - 7200_000);
    await writeFile(a.part(row.id), 'data');
    await utimes(a.part(row.id), past, past);
    await initArchiveStore(d, root, () => {});
    assert.equal((await d.archiveStore.get(row.id))?.tempOwner, a.owner);
    assert.equal(await readFile(a.part(row.id), 'utf8'), 'data');
    await d.archiveStore.commit([second.id]);
    assert.deepEqual(await d.archiveStore.markDeleting([second.id], new Date(), true), []);
    a.stop();
    await utimes(join(root, 'tmp', a.owner), past, past);
    await initArchiveStore(d, root, () => {});
    assert.equal(await d.archiveStore.get(row.id), null);
    await assert.rejects(readFile(a.part(row.id)), { code: 'ENOENT' });
    assert.equal((await d.archiveStore.get(second.id))?.state, 'stored');
  });

  await t.test('stored archives without a dossier record are dropped after an hour', async () => {
    await d.archiveStore.setQuota([owner], 1000, owner);
    const obj = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'Archives', summaryMd: '' });
    const itemId = newId();
    const row = (item: string, dossierId = obj.id) => ({
      id: newId(), ownerId: owner, kind: 'archive' as const, itemId: item, dossierId, archiveId: newId(), size: 4, format: 'wacz', mime: null, sha256: '0'.repeat(64),
    });
    const [kept, lost, fresh, foreign] = [row(itemId), row(itemId), row(itemId), row(itemId, newId())];
    await d.archiveStore.reserve([kept, lost, fresh, foreign]);
    await d.archiveStore.commit([kept.id, lost.id, fresh.id, foreign.id]);
    await d.dossiers.addItem(obj.id, {
      id: itemId, type: 'link', url: 'https://example.com/', position: 1, createdAt: new Date().toISOString(),
      archives: [{ id: kept.archiveId, at: new Date().toISOString(), by: owner, storage: 'server', files: [{ format: 'wacz', storeId: kept.id, name: 'a.wacz', size: 4, sha256: kept.sha256 }] }],
    } as never, owner);
    await pool.query("UPDATE archive_store_files SET stored_at=now()-interval '2 hours' WHERE id = ANY($1::uuid[])", [[kept.id, lost.id, foreign.id]]);
    const dropped = await d.archiveStore.dropOrphanArchives(new Date(Date.now() - 3600_000));
    assert.deepEqual(dropped.map((f) => f.id).sort(), [lost.id, foreign.id].sort());
    assert.equal(await d.archiveStore.get(lost.id), null);
    assert.ok(await d.archiveStore.get(kept.id));
    assert.ok(await d.archiveStore.get(fresh.id));
    await d.archiveStore.remove([kept, lost, fresh, foreign].map((f) => f.id));
  });

  await t.test('encrypted chunks, immutable preview, atomic receipt and retries across restarts', async () => {
    const a = new PgUploads(pool);
    const b = new PgUploads(pool);
    const obj = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'Test', summaryMd: '' });
    const password = 'temporary-test-password';
    const zip = await exportDossier(d, owner, obj, { id: obj.id, author: '', note: '', password, options: { editable: true } });
    const data = Buffer.from(zip.data, 'base64');
    const id = await a.append(other, undefined, data.subarray(0, 10));
    await assert.rejects(b.append(owner, id, data), /UPLOAD_EXPIRED/);
    await b.append(other, id, data.subarray(10));
    await assert.rejects(a.commit(d, other, id, password), /UPLOAD_EXPIRED/);
    await assert.rejects(b.inspect(d, owner, id, password), /UPLOAD_EXPIRED/);
    await assert.rejects(b.inspect(d, other, id, ''), /NEED_PASSWORD/);
    assert.equal((await a.inspect(d, other, id, password)).root.title, 'Test');
    await assert.rejects(b.append(other, id, data), /UPLOAD_EXPIRED/);
    await assert.rejects(a.commit(d, other, id, 'wrong'), /BAD_PASSWORD/);
    const broken: Deps = { ...d, atomic(scope, work) {
      return d.atomic(scope, async tx => {
        await work(tx);
        throw new Error('after receipt');
      });
    } };
    await assert.rejects(b.commit(broken, other, id, password), /after receipt/);
    assert.equal((await pool.query('SELECT result FROM import_uploads WHERE id=$1', [id])).rows[0].result, null);
    assert.equal((await d.dossiers.findByUid(other, [obj.uid])).length, 0);
    const receipt = await b.commit(d, other, id, password);
    assert.equal((await d.dossiers.get(receipt.id))?.ownerId, other);
    assert.deepEqual(await new PgUploads(pool).commit(d, other, id, ''), receipt);
    await assert.rejects(a.commit(d, owner, id, password), /UPLOAD_EXPIRED/);
    assert.equal((await pool.query('SELECT * FROM import_chunks')).rowCount, 0);
    const next = await a.append(other, undefined, data);
    await pool.query('UPDATE import_uploads SET expires_at=now()');
    await assert.rejects(b.inspect(d, other, next, password), /UPLOAD_EXPIRED/);
  });

  await t.test('late cancellation while saving initial search state is persisted and releases local job', async () => {
    const history = new TransientSearches(pool);
    const job = { id: newId(), state: 'running', userId: owner, startedAt: new Date().toISOString() };
    const jobs = new Map([[job.id, job]]);
    const view = () => ({ id: job.id, state: job.state, startedAt: job.startedAt });
    const tracked = history.track('email', jobs, job, view, view);
    job.state = 'cancelled';
    await tracked;
    assert.equal(jobs.size, 0);
    assert.equal((await history.get(owner, 'email', job.id))?.state, 'cancelled');
    await pool.query('DELETE FROM transient_searches WHERE id=$1', [job.id]);
  });

  await t.test('long-running search survives cleanup, completed history is capped and expires', async () => {
    const history = new TransientSearches(pool);
    const start = Date.now() - 7200_000;
    const job = { id: newId(), state: 'running', startedAt: new Date(start).toISOString() };
    await history.start(owner, 'google', job, job);
    await pool.query("UPDATE transient_searches SET expires_at=now()-interval '1 hour'");
    await history.sweep();
    const done = { ...job, state: 'done' };
    await history.finish(owner, 'google', done, done);
    assert.deepEqual(await history.get(owner, 'google', job.id), done);
    for (let i = 1; i <= 20; i++) {
      const next = { ...done, id: newId(), startedAt: new Date(start + i).toISOString() };
      await history.start(owner, 'google', next, next);
    }
    assert.equal((await history.recent(owner, 'google', [])).length, 20);
    assert.equal(await history.get(owner, 'google', job.id), null);
    await pool.query("UPDATE transient_searches SET expires_at=now()");
    await history.sweep();
    assert.equal((await pool.query('SELECT id FROM transient_searches')).rowCount, 0);
  });

  for (const kind of ['pages', 'email', 'google'] as const) {
    await t.test(kind + ' search history isolates users and restores completed and interrupted searches', async () => {
      const a = new TransientSearches(pool);
      const b = new TransientSearches(pool);
      const first = { id: newId(), state: 'running', startedAt: new Date().toISOString() };
      const done = { ...first, state: 'done', report: 'synthetic' };
      const pending = { ...first, id: newId() };
      await a.start(owner, kind, first, first);
      await a.finish(owner, kind, done, { ...first, state: 'done' });
      await a.start(owner, kind, pending, pending);
      await b.recover();
      assert.equal(await b.get(other, kind, first.id), null);
      assert.deepEqual(await b.recent(other, kind, []), []);
      assert.deepEqual(await b.get(owner, kind, first.id), done);
      assert.equal((await b.get(owner, kind, pending.id))?.state, 'cancelled');
      assert.equal((await b.recent(owner, kind, [done])).length, 2);
      await pool.query('UPDATE transient_searches SET expires_at=now() WHERE kind=$1', [kind]);
      assert.equal(await b.get(owner, kind, first.id), null);
      assert.deepEqual(await b.recent(owner, kind, []), []);
    });
  }
});
