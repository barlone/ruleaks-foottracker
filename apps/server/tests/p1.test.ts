import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import cookie from '@fastify/cookie';
import { initArchiveStore, storeMedia, openStoredMedia, finishDeletes } from '../src/archive/store.ts';
import { newId, serverMediaUrl, type Dossier, type Share } from '@ft/shared';
import Fastify from 'fastify';
import { fastifyTRPCPlugin } from '@trpc/server/adapters/fastify';
import type { Deps } from '../src/ports.ts';
import { VersionConflict } from '../src/ports.ts';
import { PgUsers } from '../src/adapters/postgres/users.ts';
import { PgLists } from '../src/adapters/postgres/lists.ts';
import { PgDossiers } from '../src/adapters/postgres/dossiers.ts';
import { PgInvestigations } from '../src/adapters/postgres/investigations.ts';
import { PgArchiveStore } from '../src/adapters/postgres/archiveStore.ts';
import { PgSearches } from '../src/adapters/postgres/searches.ts';
import { PgTags } from '../src/adapters/postgres/tags.ts';
import { PgRelations } from '../src/adapters/postgres/relations.ts';
import { PgTasks } from '../src/adapters/postgres/tasks.ts';
import { exportDossier } from '../src/export/build.ts';
import { readPackage } from '../src/export/read.ts';
import { applyPackage, previewPackage } from '../src/export/import.ts';
import { appendChunk, inspectUpload, commitUpload, dropUpload } from '../src/export/uploads.ts';
import { saveArchive } from '../src/archive/save.ts';
import { DocumentBudget, MAX_BATCH, Slots } from '../src/limits.ts';
import { PdfQueue } from '../src/pdf/render.ts';
import { cluster } from './cluster.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore, pgAtomic } = await import('../src/deps.ts');
const { config } = await import('../src/config.ts');
const { registerScanFiles } = await import('../src/scan-files.ts');
const { scansRouter } = await import('../src/routers/scans.ts');
const { publicProcedure, router, makeCreateContext } = await import('../src/trpc.ts');
const { dossiersRouter, saveItems } = await import('../src/routers/dossiers.ts');
const { listSearchSteps } = await import('../src/search/listSearch.ts');
const { RemoteTasks } = await import('../src/tasks/remote.ts');
const { stepTaskHandler } = await import('../src/tasks/steps.ts');

function memory() {
  return {
    ...memoryStore(null), notifier: null, soloUserId: null, scans: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'test' },
  } as unknown as Deps;
}

const user = async (d: Deps, tgId: string) => (await d.users.upsertByTgId({ tgId, username: null, displayName: tgId })).id;
const dossier = (d: Deps, ownerId: string, title = 'A', uid?: string) =>
  d.dossiers.create({ ownerId, kind: 'person', title, summaryMd: '', uid });
const share = (userId: string): Share => ({ userId, role: 'editor', displayName: 'editor' });
async function ftx(d: Deps, obj: Dossier) {
  const zip = await exportDossier(d, obj.ownerId, obj, { id: obj.id, author: '', note: '', password: '', options: { editable: true } });
  return Buffer.from(zip.data, 'base64');
}

for (const mode of ['memory', 'postgres']) {
  test(mode, { skip: mode === 'postgres' && !process.env.FT_TEST_PG_BIN ? 'Set FT_TEST_PG_BIN to a PostgreSQL 18 bin directory' : false }, async (t) => {
    const d = memory();
    let db: Awaited<ReturnType<typeof cluster>>['pool'] | undefined;
    const root = await mkdtemp(join(tmpdir(), 'p1-files-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const storage = join(root, 'storage');
    if (mode === 'postgres') {
      const { pool, close } = await cluster(process.env.FT_TEST_PG_BIN!);
      db = pool;
      t.after(close);
      await t.test('transaction checks live PostgreSQL token expiry and revocation', async () => {
        const u = { tgId: '90000005', displayName: 'test', username: null };
        const uid = (await new PgUsers(pool).upsertByTgId(u)).id;
        const token = newId();
        await pool.query(`WITH t AS (INSERT INTO tokens (token) VALUES ($1) RETURNING row_id)
          UPDATE users SET token_id = (SELECT row_id FROM t) WHERE id = $2`, [token, uid]);
        const live = () => pgAtomic(pool).call(d, { kind: 'lists', ids: [], userId: uid }, tx => tx.bot.getApiToken(u.tgId));
        assert.equal(await live(), token);
        await pool.query("UPDATE tokens SET valid_to = DATE '2001-01-01' WHERE token = $1", [token]);
        assert.equal(await live(), null);
        await pool.query('UPDATE tokens SET valid_to = NULL, disabled = TRUE WHERE token = $1', [token]);
        assert.equal(await live(), null);
      });
      Object.assign(d, {
        atomic: pgAtomic(pool), users: new PgUsers(pool), lists: new PgLists(pool), dossiers: new PgDossiers(pool),
        investigations: new PgInvestigations(pool), searches: new PgSearches(pool), archiveStore: new PgArchiveStore(pool),
        tags: new PgTags(pool), relations: new PgRelations(pool), tasks: new PgTasks(pool),
      });
    }
    await initArchiveStore(d, storage, () => {});
    const owner = await user(d, '90000001');
    const viewer = await user(d, '90000002');
    const editor = await user(d, '90000003');
    d.soloUserId = owner;
    if (db && process.env.FT_TEST_PROFILE === '1') {
      const pool = db;
      await t.test('FTX API profile at normal and near-limit input sizes', async (sub) => {
        const app = Fastify();
        sub.after(() => app.close());
        await app.register(cookie, { secret: newId() });
        await app.register(fastifyTRPCPlugin, { prefix: '/trpc', trpcOptions: { router: dossiersRouter, createContext: makeCreateContext(d) } });
        const who = await user(d, '90000006');
        const cookies = { [config.sessionCookie]: app.signCookie(await d.sessions.create(who, 600000)) };
        const MiB = 1024 ** 2;
        await d.archiveStore.setQuota([who], 100 * MiB, owner);
        for (const size of [MiB, 64 * MiB - 8192]) {
          const obj = await dossier(d, who);
          const items = [];
          for (let left = size; left > 0; ) {
            const bytes = Buffer.alloc(Math.min(left, 24 * MiB), items.length);
            bytes.set([0xff, 0xd8, 0xff]);
            const file = await storeMedia(d, who, { dossierId: obj.id }, Readable.from([bytes]), bytes.length);
            items.push({ id: newId(), mediaId: newId(), type: 'media' as const, url: file.url,
              position: items.length, createdAt: new Date().toISOString() });
            left -= bytes.length;
          }
          await saveItems(d, obj, who, items);
          const start = performance.now();
          let peak = process.memoryUsage.rss(), busy = 0, queued = 0;
          const sample = () => {
            peak = Math.max(peak, process.memoryUsage.rss());
            busy = Math.max(busy, pool.totalCount - pool.idleCount);
            queued = Math.max(queued, pool.waitingCount);
          };
          const timer = setInterval(sample, 5);
          pool.on('acquire', sample);
          try {
            const result = await app.inject({ url: '/trpc/exportFile', method: 'POST', cookies,
              payload: { id: obj.id, author: '', note: '', password: '', options: { editable: true } } });
            sample();
            assert.equal(result.statusCode, 200);
            sub.diagnostic(JSON.stringify({ bytes: size, ms: Math.round(performance.now() - start),
              peakRssMiB: Math.round(peak / MiB), maxBusy: busy, maxWaiting: queued }));
          } finally {
            clearInterval(timer);
            pool.off('acquire', sample);
          }
        }
      });
    }
    for (const name of ['dossiers', 'lists', 'investigations'] as const) {
      await t.test('concurrent revocation and atomic publication — ' + name, async () => {
        const repo = d[name];
        const obj = await repo.create({ ownerId: owner, title: 'Shared', summaryMd: '', kind: 'person', descriptionMd: '' });
        const a = share(viewer), b = share(editor);
        await assert.rejects(repo.setShares(obj.id, [b], viewer, obj.version, true), /NOT_FOUND/);
        const shared = await repo.setShares(obj.id, [a, b], owner, obj.version, true);
        assert.equal(shared.visibility, 'shared');
        const results = await Promise.allSettled([[a], [b]].map(left => repo.setShares(obj.id, left, owner, shared.version, false)));
        assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
        assert.ok(results.some(x => x.status === 'rejected' && x.reason instanceof VersionConflict));
        const current = (await repo.get(obj.id))!;
        assert.equal(current.shares.length, 1);
        assert.deepEqual((await repo.setShares(obj.id, [], owner, current.version, false)).shares, []);
      });
    }

    await t.test('FTX refuses new match, update, deletion and recreation after preview', async () => {
      const original = await dossier(d, owner);
      const pkg = await readPackage(await ftx(d, original), '');
      const plan = await previewPackage(d, viewer, pkg);
      assert.equal(plan.preview.dossiers[0]!.existing, null);
      const created = await dossier(d, viewer, 'New', original.uid);
      await assert.rejects(applyPackage(d, viewer, pkg, plan), VersionConflict);
      const second = await previewPackage(d, viewer, pkg);
      await d.dossiers.update(created.id, created.version, { title: 'Changed' });
      await assert.rejects(applyPackage(d, viewer, pkg, second), VersionConflict);
      assert.equal((await d.dossiers.get(created.id))!.title, 'Changed');
      const last = await previewPackage(d, viewer, pkg);
      await d.dossiers.remove(created.id);
      await assert.rejects(applyPackage(d, viewer, pkg, last), VersionConflict);
      await dossier(d, viewer, 'Newer', original.uid);
      await assert.rejects(applyPackage(d, viewer, pkg, last), VersionConflict);
    });

    await t.test('FTX validates investigations and rolls back even after relations and final graph write', async () => {
      const original = await dossier(d, owner);
      const pkg = await readPackage(await ftx(d, original), '');
      const first = pkg.dossiers[0]!;
      pkg.dossiers.push({ ...first, key: 'd2', uid: newId() });
      pkg.relations.push({ from: first.key, to: 'd2', type: 'Test', fromNote: null, toNote: null, createdAt: new Date().toISOString() });
      const inv = await d.investigations.create({ ownerId: viewer, title: 'Before', descriptionMd: '' });
      pkg.investigation = { key: 'i1', uid: inv.uid, title: 'Imported', descriptionMd: '', updatedAt: inv.updatedAt, tags: [], nodes: [], edges: [], facts: [], hypotheses: [] };
      const stale = await previewPackage(d, viewer, pkg);
      await d.investigations.update(inv.id, inv.version, { title: 'Changed' });
      await assert.rejects(applyPackage(d, viewer, pkg, stale), VersionConflict);
      const plan = await previewPackage(d, viewer, pkg);
      const broken: Deps = { ...d, atomic: (scope, work) => d.atomic(scope, async tx => {
        const replace = tx.investigations.replaceContent.bind(tx.investigations);
        tx.investigations.replaceContent = async (...args) => {
          await replace(...args);
          throw new Error('final stage failed');
        };
        return work(tx);
      }) };
      await assert.rejects(applyPackage(broken, viewer, pkg, plan), /final stage failed/);
      assert.equal((await d.investigations.get(inv.id))!.title, 'Changed');
      assert.deepEqual(await d.dossiers.findByUid(viewer, [original.uid]), []);
      assert.ok(!(await d.relations.listTypes(viewer)).some(x => x.text === 'Test'));
      await applyPackage(d, viewer, pkg, plan);
      const [created] = await d.dossiers.findByUid(viewer, [original.uid]);
      const [relation] = await d.relations.list(created!.id);
      assert.ok(relation);
      const confirmed = await previewPackage(d, viewer, pkg);
      await d.relations.add({ dossierId: relation.fromId, otherId: relation.toId, typeId: relation.typeId, note: 'new' }, viewer);
      await assert.rejects(applyPackage(d, viewer, pkg, confirmed), VersionConflict);
      assert.equal((await d.relations.get(relation.id))!.fromNote, 'new');
      assert.equal((await d.investigations.get(inv.id))!.title, 'Imported');
    });

    await t.test('FTX rolls back a partially written package, including placeholders', async () => {
      const original = await dossier(d, owner);
      const pkg = await readPackage(await ftx(d, original), '');
      const other = { ...pkg.dossiers[0]!, key: 'd2', uid: newId() };
      pkg.dossiers.push(other);
      const existing = await dossier(d, editor, 'Before', original.uid);
      const plan = await previewPackage(d, editor, pkg);
      const broken: Deps = { ...d, atomic: (scope, work) => d.atomic(scope, async tx => {
        const replace = tx.dossiers.replaceContent.bind(tx.dossiers);
        let count = 0;
        tx.dossiers.replaceContent = (...args) => {
          if (++count === 2) throw new Error('injected failure');
          return replace(...args);
        };
        return work(tx);
      }) };
      await assert.rejects(applyPackage(broken, editor, pkg, plan), /injected failure/);
      assert.deepEqual(await d.dossiers.get(existing.id), existing);
      assert.deepEqual(await d.dossiers.findByUid(editor, [other.uid]), []);
      await applyPackage(d, editor, pkg, plan);
      assert.equal((await d.dossiers.get(existing.id))!.title, original.title);
    });

    await t.test('FTX one inspection at a time, owner isolation, idempotent commit', async () => {
      const original = await dossier(d, owner);
      const id = appendChunk(viewer, undefined, await ftx(d, original));
      await assert.rejects(inspectUpload(d, editor, id, ''), /UPLOAD_EXPIRED/);
      const first = inspectUpload(d, viewer, id, '');
      await assert.rejects(inspectUpload(d, viewer, id, ''), /IMPORT_BUSY/);
      assert.throws(() => appendChunk(viewer, id, Buffer.from('a')), /IMPORT_BUSY/);
      await first;
      const result = await commitUpload(d, viewer, id);
      const before = await d.dossiers.get(result.id);
      assert.deepEqual(await commitUpload(d, viewer, id), result);
      assert.deepEqual(await d.dossiers.get(result.id), before);
      dropUpload(id);
    });

    await t.test('media attachment, rollback and cleanup are mutually exclusive', async () => {
      const obj = await dossier(d, owner);
      const fileId = newId();
      const item = { type: 'media' as const, mediaId: newId(), id: newId(), position: 0,
        createdAt: new Date().toISOString(), url: serverMediaUrl(obj.id, fileId) };
      await d.archiveStore.setQuota([owner], 1000, owner);
      await d.archiveStore.reserve([{ id: fileId, ownerId: owner, kind: 'media', dossierId: obj.id, itemId: null,
        archiveId: null, format: 'png', mime: 'image/png', size: 10, sha256: '1'.repeat(64) }]);
      await d.archiveStore.commit([fileId]);
      const before = new Date(Date.now() + 60000);
      const lost = await d.archiveStore.unattached(before);
      assert.ok(lost.some(f => f.id === fileId));
      await assert.rejects(saveItems(d, obj, owner, [item, { ...item, id: newId() }]), /MEDIA_FILE_GONE/);
      assert.equal((await d.dossiers.get(obj.id))!.items.length, 0);
      assert.equal((await d.archiveStore.get(fileId))!.itemId, null);
      await saveItems(d, obj, owner, [item]);
      assert.deepEqual(await d.archiveStore.markDeleting([fileId], before), []);
      assert.equal((await d.archiveStore.get(fileId))!.itemId, item.id);
      await d.archiveStore.markDeleting([fileId]);
      assert.equal(await d.archiveStore.get(fileId), null);
      assert.ok((await d.archiveStore.pendingDeletes()).some(f => f.id === fileId));
      assert.equal((await d.archiveStore.usage(owner)).used, 10);
    });

    await t.test('failed FTX keeps old media readable, unavailable disk defers quota release', async () => {
      const original = await dossier(d, owner);
      const pkg = await readPackage(await ftx(d, original), '');
      const obj = await dossier(d, viewer, 'Old', original.uid);
      await d.archiveStore.setQuota([viewer], 1024, owner);
      const bytes = Buffer.from('%PDF-test');
      const file = await storeMedia(d, viewer, { dossierId: obj.id }, Readable.from([bytes]), bytes.length);
      const item = { type: 'media' as const, mediaId: newId(), id: newId(), position: 0,
        createdAt: new Date().toISOString(), url: file.url };
      await saveItems(d, obj, viewer, [item]);
      const plan = await previewPackage(d, viewer, pkg);
      const broken: Deps = { ...d, atomic: (scope, work) => d.atomic(scope, async tx => {
        await work(tx);
        throw new Error('rollback');
      }) };
      await assert.rejects(applyPackage(broken, viewer, pkg, plan), /rollback/);
      assert.ok(await openStoredMedia(d, obj.id, file.id));
      const exported = await readPackage(await ftx(d, (await d.dossiers.get(obj.id))!), '');
      assert.deepEqual(Buffer.from([...exported.media.values()][0]!.bytes), bytes);
      await rename(storage, join(root, 'unmounted'));
      try {
        await applyPackage(d, viewer, pkg, plan);
        assert.equal((await d.archiveStore.usage(viewer)).used, bytes.length);
        assert.equal(await d.archiveStore.get(file.id), null);
      } finally {
        await rename(join(root, 'unmounted'), storage);
      }
      await finishDeletes(d, await d.archiveStore.pendingDeletes());
      assert.equal((await d.archiveStore.usage(viewer)).used, 0);
    });

    await t.test('late URL change and loss of edit rights cancel archive upload', async () => {
      const obj = await dossier(d, owner);
      const item = { id: newId(), type: 'link' as const, position: 0, url: 'https://example.org/a',
        platform: 'web' as const, createdAt: new Date().toISOString() };
      const initial = await d.dossiers.addItems(obj.id, [item], owner);
      const shared = await d.dossiers.setShares(obj.id, [share(editor)], owner, initial.version, true);
      const input = { userId: editor, dossierId: obj.id, itemId: item.id, url: item.url, at: item.createdAt, channel: null,
        files: [{ format: 'pdf' as const, sha256: '0'.repeat(64), file: { size: 1, open: () => { throw new Error('mock'); } } }] };
      let cleanup = 0;
      let during = async () => { await d.dossiers.updateItem(obj.id, { ...item, url: 'https://example.org/b' }); };
      const mock = { ...d, drive: {
        upload: async () => { await during(); return ['test']; },
        trash: async () => { cleanup++; },
      } } as unknown as Deps;
      const save = () => saveArchive(mock, 'drive', input, new AbortController().signal);
      await assert.rejects(save(), /ARCHIVE_LINK_GONE/);
      const reset = await d.dossiers.updateItem(shared.id, item);
      during = async () => { await d.dossiers.setShares(obj.id, [], owner, reset.version, false); };
      await assert.rejects(save(), /NO_RIGHTS/);
      assert.equal(cleanup, 2);
      assert.equal((await d.dossiers.get(obj.id))!.items[0]!.type, 'link');
      during = async () => {};
      input.userId = owner;
      const failing = { ...mock, atomic: async () => { throw new Error('write failed'); } };
      await assert.rejects(saveArchive(failing, 'drive', input, new AbortController().signal), /write failed/);
      assert.equal(cleanup, 3);
      await Promise.all([save(), save()]);
      const link = (await d.dossiers.get(obj.id))!.items[0]!;
      assert.ok(link.type === 'link' && link.archives?.length === 2);
    });

    await t.test('scan permissions follow source, owner and history, never saved data or imports', async () => {
      const id = newId(), other = newId();
      const photo = newId();
      const response = (scan: string) => ({ job: { leaks: [{ tuples: [{}, { scans: [scan], photos: [photo] }] }] } });
      const data = { section: 'attr' as const, state: 'done' as const, kind: 'names', query: 'test', deep: false, params: {},
        candidates: null, error: null, result: response(id), startedAt: new Date().toISOString() };
      const job = await d.searches.create({ ...data, userId: owner, gatewayJobId: null, gatewayService: 'ruleaks' });
      const app = Fastify();
      t.after(() => app.close());
      await app.register(cookie, { secret: newId() });
      let hits = 0;
      const apiDeps: Deps = { ...d, soloUserId: null, scans: {
        image: async () => { hits++; return { status: 'not-modified', etag: null }; },
        meta: async () => { hits++; return null; },
      }, photos: { image: async () => ({ status: 'not-modified', etag: null }) } };
      registerScanFiles(app, apiDeps);
      await app.register(fastifyTRPCPlugin, { prefix: '/trpc', trpcOptions: { router: scansRouter, createContext: makeCreateContext(apiDeps) } });
      const request = async (who: string, expected: [number, number]) => {
        const sid = await apiDeps.sessions.create(who, 60000);
        const cookies = { [config.sessionCookie]: app.signCookie(sid) };
        const image = await app.inject({ url: '/scans/' + job.id + '/' + id, cookies });
        assert.equal(image.statusCode, expected[0]);
        assert.match(String(image.headers['cache-control']), /no-store/);
        // Фотографии — по своему адресу и своему списку uuid: скан за фотографию (и наоборот) не выдаётся.
        const photoStatus = async (path: string) => (await app.inject({ url: '/scans/' + job.id + path, cookies })).statusCode;
        assert.equal(await photoStatus('/photo/' + photo), expected[0]);
        assert.equal(await photoStatus('/photo/' + id), 404);
        assert.equal(await photoStatus('/' + photo), 404);
        const input = encodeURIComponent(JSON.stringify({ jobId: job.id, ids: [id] }));
        const meta = await app.inject({ url: '/trpc/meta?input=' + input, cookies });
        assert.equal(meta.statusCode, expected[1]);
      };
      await request(owner, [304, 200]);
      await request(viewer, [404, 404]);
      const allowed = (who: string, ids: string[]) => d.searches.permitsScans(job.id, who, ids);
      assert.ok(await allowed(owner, [id]));
      assert.ok(!await allowed(viewer, [id]));
      assert.ok(!await allowed(owner, [id, other]));
      await d.searches.setSaved(job.id, owner, response(other));
      assert.ok(!await allowed(owner, [other]));
      const imported = await d.searches.importSnapshot(editor, data);
      assert.ok(!await d.searches.permitsScans(imported, editor, [id]));
      await d.searches.clear(owner, 'attr');
      await request(owner, [404, 404]);
      assert.equal(hits, 2);
      assert.ok(!await allowed(owner, [id]));
    });

    await t.test('list search checks access on open, dispatch and apply', async () => {
      const source = await d.lists.create({ ownerId: viewer, title: 'Source', descriptionMd: '' });
      const visible = await d.lists.setShares(source.id, [share(owner)], viewer, source.version, true);
      const target = await d.lists.create({ ownerId: editor, title: 'Target', descriptionMd: '' });
      const shared = await d.lists.setShares(target.id, [share(owner)], editor, target.version, true);
      await d.tasks.create({ id: newId(), kind: 'list-search', ownerId: owner,
        params: { req: { sourceId: source.id, targetId: target.id, checks: [] }, cols: [] },
        plan: [{ id: newId(), pos: 1, queries: [] }], progress: { done: 0 } });
      // Аренда уже истекла: ниже то же задание перехватит воркер.
      const task = (await d.tasks.claim('first', ['list-search'], 1, -1, { ownerId: owner }))[0]!;
      let active = true;
      const scope = { ...d, bot: { ...d.bot, getAccess: async () => ({ active, until: null, unlimited: active, reason: null }) } };
      const steps = listSearchSteps(scope);
      const run = await steps.open(task);
      assert.ok('next' in run);
      assert.equal(await run.authorize(), null);
      const hidden = await d.lists.update(source.id, visible.version, { visibility: 'private' });
      assert.equal((await run.authorize())?.state, 'failed');
      assert.ok('state' in await steps.open(task));
      await d.lists.update(source.id, hidden.version, { visibility: 'shared' });
      assert.equal(await run.authorize(), null);
      active = false;
      assert.ok('state' in await steps.open(task));
      assert.equal((await run.authorize())?.state, 'failed');
      assert.equal((await run.apply(0, { outcomes: [] }))?.state, 'failed');
      active = true;
      const remote = new RemoteTasks(scope, [{ ...steps, remote: true }], () => {});
      const worker = { ...await d.workers.create({ id: newId(), ownerId: owner, name: 'test', secretHash: '0'.repeat(64), createdBy: owner }), capabilities: ['gateway'] };
      const jobs = await remote.claim(worker, 'test', 1, () => false);
      assert.equal(jobs[0]?.taskId, task.id);
      assert.deepEqual([jobs[0]?.unit.seq, jobs[0]?.unit.total], [0, 1], 'шагов — сколько строк в плане');
      await d.lists.setShares(target.id, [], editor, shared.version, false);
      await assert.rejects(run.apply(0, { outcomes: [] }), /TASK_LOST/);
      assert.equal((await remote.result(worker, 'test', task.id, 0, { outcomes: [] })).state, 'done');
      assert.equal((await d.tasks.get(task.id))?.state, 'failed');
      assert.ok('state' in await steps.open(task));
      const result = await stepTaskHandler(steps).run(task, { signal: new AbortController().signal, save: async () => {} });
      assert.equal(result.state, 'failed');
      assert.equal((await d.lists.get(target.id))!.rows.length, 0);
    });
  });
}

test('Fastify rejects oversized tRPC batches before running any procedure', async (t) => {
  const app = Fastify({ routerOptions: { maxParamLength: 1000 } });
  t.after(() => app.close());
  let called = 0;
  const api = router({ ping: publicProcedure.query(() => ++called) });
  await app.register(fastifyTRPCPlugin, { prefix: '/trpc', trpcOptions: { router: api, maxBatchSize: MAX_BATCH } });
  const batch = (n: number) => app.inject({ method: 'GET', url: '/trpc/' + Array(n).fill('ping').join(',') + '?batch=1' });
  assert.equal((await batch(MAX_BATCH + 1)).statusCode, 400);
  assert.equal(called, 0);
  assert.equal((await batch(MAX_BATCH)).statusCode, 200);
  assert.equal(called, MAX_BATCH);
});

test('resource limits reject excess work and return slots after failures', async () => {
  const slots = new Slots(2, 1);
  const a = Promise.withResolvers<void>();
  const first = slots.run('A', () => a.promise);
  await assert.rejects(slots.run('A', async () => {}), /SERVER_BUSY/);
  const second = slots.run('B', () => a.promise);
  await assert.rejects(slots.run('C', async () => {}), /SERVER_BUSY/);
  a.resolve();
  await Promise.all([first, second]);
  await assert.rejects(slots.run('A', async () => { throw new Error('failed'); }));
  await slots.run('A', async () => {});
  const budget = new DocumentBudget(10);
  budget.take(6);
  budget.take(4);
  assert.throws(() => budget.take(1), /FILE_TOO_LARGE/);
});

test('PDF timeout only rejects its own job, queued job starts afterwards', async () => {
  const queue = new PdfQueue();
  const a = Promise.withResolvers<Buffer>();
  let started = false;
  const first = queue.run(() => a.promise);
  const next = queue.run(async () => { started = true; return Buffer.from('second'); });
  await assert.rejects(queue.run(async () => Buffer.alloc(0)), /SERVER_BUSY/);
  assert.equal(started, false);
  a.reject(new Error('timeout'));
  await assert.rejects(first, /timeout/);
  assert.equal((await next).toString(), 'second');
});
