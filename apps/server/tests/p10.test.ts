import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http, { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { LIST_MAX_ROWS, newId, type TgTrackingChange } from '@ft/shared';
import { HttpDriveStorage, sealToken } from '../src/adapters/http/drive.ts';
import { MemoryDriveAccounts } from '../src/adapters/memory/drive.ts';
import type { Deps, WorkerRecord } from '../src/ports.ts';

// Исправления четвёртого аудита, вторая часть: колонки и предел строк поиска списком, опрос шлюза по токенам,
// одноразовые изменения отслеживаний, повторная выдача задания воркеру, сохранение архивов.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { HttpGateway } = await import('../src/adapters/http/gateway.ts');
const { listSearchSteps } = await import('../src/search/listSearch.ts');
const { checkTrackings, forgetAttrs } = await import('../src/trackings/changes.ts');
const { RemoteTasks } = await import('../src/tasks/remote.ts');
const { archiveJob, dismissArchive, drainArchives, initArchiveJobs, saveArchiveJob, startArchive } = await import('../src/archive/jobs.ts');
const { saveArchive } = await import('../src/archive/save.ts');
const wf = await import('../src/worker-files.ts');

const memory = () => ({
  ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null, gateway: {},
  bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' },
}) as unknown as Deps;
const person = async (d: Deps, tgId: string) => (await d.users.upsertByTgId({ tgId, displayName: tgId })).id;
const until = async (ok: () => unknown) => {
  for (let i = 0; !ok(); i++) {
    if (i > 400) throw new Error('не дождались');
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function listTask(d: Deps, rows = 1, cells = 1) {
  const owner = await person(d, '1');
  const [phone, mark] = [newId(), newId()];
  const make = async (title: string, columns: unknown[]) => {
    const l = await d.lists.create({ ownerId: owner, title, descriptionMd: '' });
    return d.lists.saveColumns(l.id, l.version, columns as never);
  };
  const source = await make('s', [{ id: mark, title: 'ok', type: 'flag' }]);
  const target = await make('t', [{ id: phone, title: 'p', type: 'phones' }, { id: newId(), title: 'x', type: 'text' }]);
  await d.tasks.create({
    id: newId(), kind: 'list-search', ownerId: owner,
    params: { req: { sourceId: source.id, targetId: target.id, checks: [], markColumnId: mark }, cols: [{ id: phone, field: 'phones', multi: false }] },
    plan: Array.from({ length: rows }, (_, i) => ({ id: newId(), pos: i + 1, queries: Array.from({ length: cells }, () => ({ kind: 'phone', value: '79990000000' })) })),
    progress: { total: rows, done: 0, written: 0, errors: 0, marked: 0 },
  });
  const task = (await d.tasks.claim('r', ['list-search'], 1, 60_000, { ownerId: owner }))[0]!;
  const steps = listSearchSteps(d);
  const run = await steps.open(task);
  assert.ok('next' in run);
  const answer = (...phones: string[]) => ({ outcomes: [{ ok: true, body: { job: { state: 'done', leaks: [{ leak: 'l', tuples: phones.map((p) => ({ phones: [p] })) }] } } }] });
  return { owner, source, target, run, task, steps, answer };
}

test('26: a removed or retyped column stops the list search before anything is lost', async () => {
  for (const which of ['target', 'type', 'mark'] as const) {
    const d = memory();
    const { source, target, run, task, steps, answer } = await listTask(d);
    if (which === 'target') await d.lists.saveColumns(target.id, target.version, target.columns.slice(1));
    if (which === 'type') await d.lists.saveColumns(target.id, target.version, target.columns.map((c) => ({ ...c, type: 'text' })));
    if (which === 'mark') await d.lists.saveColumns(source.id, source.version, []);
    const end = await run.apply(0, answer('79990000001'));
    assert.equal(end?.state, 'failed');
    assert.match(String(end?.error), which === 'mark' ? /колонку отметки/ : /колонку, в которую пишет поиск/);
    assert.equal((await d.lists.head(target.id))!.rowCount, 0);
    assert.equal((run.progress() as { done: number }).done, 0, 'строка останется для продолжения');
    assert.ok('state' in await steps.open(task), 'заново не открывается');
  }
});

test('26: other edits of the lists do not stop it', async () => {
  const d = memory();
  const { target, run, answer } = await listTask(d);
  await d.lists.saveColumns(target.id, target.version, [{ ...target.columns[0]!, title: 'другое' }, { id: newId(), title: 'новая', type: 'inns' }]);
  assert.equal(await run.apply(0, answer('79990000001')), null);
  assert.equal((await d.lists.head(target.id))!.rowCount, 1);
});

test('27: the row limit follows the list as it is now', async () => {
  const d = memory();
  const { target, run, answer } = await listTask(d, 3);
  assert.equal(await run.apply(0, answer('79990000001')), null);
  const others = Array.from({ length: LIST_MAX_ROWS - 1 }, () => ({ id: newId(), cells: {} }));
  await d.lists.addRows(target.id, others);
  assert.equal((await run.apply(1, answer('79990000002')))?.state, 'failed', 'строки добавил кто-то другой');
  await d.lists.removeRows(target.id, others.map((r) => r.id));
  assert.equal(await run.apply(1, answer('79990000002')), null, 'место освободили');
});

test('30: an answer too big for the worker request does not stop the task', async () => {
  const d = memory();
  const { source, run } = await listTask(d, 2, 6);
  const big = { outcomes: Array.from({ length: 6 }, () => ({ ok: false, error: 'велик', code: 413 })) };
  assert.equal(await run.apply(0, big), null);
  const p = run.progress() as { done: number; errors: number; marked: number };
  assert.deepEqual([p.done, p.errors, p.marked], [1, 6, 0]);
  assert.ok(source);
  const down = { outcomes: Array.from({ length: 6 }, () => ({ ok: false, error: 'сбой' })) };
  assert.equal((await run.apply(1, down))?.state, 'failed', 'обычные сбои шлюза считаются');
});

test('28: polls of one job by two tokens do not share an answer', async (t) => {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    const token = req.headers.authorization!;
    asked.push(token);
    setTimeout(() => {
      res.writeHead(token === 'revoked' ? 401 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(token === 'revoked' ? {} : { job: { state: 'done', id: 7, leaks: [] } }));
    }, 20);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const g = new HttpGateway({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs: 2000, minIntervalMs: 0, pollIntervalMs: 1, jobTimeoutMs: 60_000 } as never);
  const [bad, good, same] = await Promise.all([g.poll('revoked', 'ruleaks', '7'), g.poll('ok', 'ruleaks', '7'), g.poll('ok', 'ruleaks', '7')]);
  assert.equal(bad.state, 'failed');
  assert.equal(good.state, 'done');
  assert.equal(same, good, 'свой повтор ждёт того же ответа');
  assert.deepEqual(asked.sort(), ['ok', 'revoked']);
});

test('29: an attribute change survives a failed save; a down database does not take it from the gateway', async () => {
  const d = memory();
  const id = await person(d, '1');
  let changes: TgTrackingChange[] = [];
  let asked = 0;
  d.gateway = {
    trackingChanges: async () => { asked++; const r = changes; changes = []; return r; },
    trackings: async () => ['1', '2'].map((tgid) => ({ tgid, createdAt: '', commentsAt: '', likesAt: '', frozen: false, notifyAlias: null })),
  } as never;
  const change = (tgid: string) => ({ tgid, comments: null, likes: null, attrs: 'a1' });
  const { get, updateSettings } = d.users;

  d.users.get = async () => { throw new Error('база'); };
  changes = [change('1')];
  await assert.rejects(checkTrackings(d, id, 't'));
  assert.equal(asked, 0);
  d.users.get = get;

  changes = [change('1'), change('2')];
  d.users.updateSettings = async () => { throw new Error('база'); };
  await assert.rejects(checkTrackings(d, id, 't'));
  d.users.updateSettings = updateSettings;
  await forgetAttrs(d, id, '2');
  assert.deepEqual(await checkTrackings(d, id, 't'), [change('1')], 'просмотренное за это время не вернулось');
  assert.deepEqual((await d.users.get(id))!.settings.trackedAttrs, { 1: 'a1' });
});

test('31: after a site restart the worker does not get its own running task twice', async () => {
  const d = memory();
  const owner = await person(d, '1');
  const worker = await d.workers.create({ id: newId(), ownerId: owner, name: 'w', secretHash: 'x', createdBy: owner }) as WorkerRecord;
  worker.capabilities = ['gateway'];
  let broken = false;
  const step = { authorize: async () => null, progress: () => ({}), next: () => ({ seq: 0, work: {} }), context: {}, apply: async () => { if (broken) throw new Error('база'); return null; } };
  const handler = { kind: 'k', capability: 'gateway', remote: true, open: async () => step };
  const site = () => new RemoteTasks(d, [handler as never], () => {});
  const once = () => { let n = 0; return () => n++ > 0; }; // воркер «отключается» после первого захвата
  const task = await d.tasks.create({ id: newId(), kind: 'k', ownerId: owner, params: {}, plan: [], progress: {} });
  const runner = `worker:${worker.id}:boot`;
  const expire = () => d.tasks.beat(task.id, runner, -1);

  assert.equal((await site().claim(worker, 'boot', 1, once())).length, 1);
  await expire();
  const fresh = site();
  assert.deepEqual(await fresh.claim(worker, 'boot', 1, once()), [], 'воркер его, скорее всего, ведёт');
  assert.equal((await fresh.beat(worker, 'boot', task.id)).state, 'continue');
  await expire();
  assert.deepEqual(await fresh.claim(worker, 'boot', 1, once()), [], 'продлевал — снова ждём');
  await expire();
  assert.equal((await fresh.claim(worker, 'boot', 1, once())).length, 1, 'не продлил — задание брошено');

  // Сайт сам ответил «потеряно»: тот же воркер берёт задание сразу.
  broken = true;
  assert.equal((await fresh.result(worker, 'boot', task.id, 0, {})).state, 'lost');
  await expire();
  assert.equal((await fresh.claim(worker, 'boot', 1, once())).length, 1);
  await expire();
  assert.equal((await site().claim(worker, 'other', 1, once())).length, 1, 'новый запуск воркера прежнего задания не ведёт');
});

test('32: a file still being saved is not an orphan, whatever the worker clock says', async (t) => {
  const d = memory();
  const owner = await person(d, '1');
  const made = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const itemId = newId();
  await d.dossiers.addItems(made.id, [{ id: itemId, type: 'link', url: 'https://e.test/', title: '', kind: 'web', position: 0, createdAt: new Date().toISOString() }] as never, owner);
  const workerId = newId();
  await d.workers.create({ id: workerId, ownerId: owner, name: 'w', secretHash: 'x', createdBy: owner, tunnelIp: '10.78.9.9' });
  await d.workers.seen(workerId, { capabilities: ['files'], slots: 1, version: '1', platform: 't' });
  const files = new Map<string, number>();
  let duringSecond: () => Promise<void> = async () => {};
  const server = http.createServer(async (req, res) => {
    const p = `dsStalker/${new URL(req.url!, 'http://x').searchParams.get('path')}`;
    const json = (v: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.method === 'GET') return json({ files: [...files].map(([path, size]) => ({ path, size, mtime: 1_700_000_000_000 })), used: 0, limit: 0, free: 1e12, truncated: false });
    if (req.method === 'DELETE') return files.delete(p), json({ ok: true });
    let n = 0;
    for await (const c of req) n += (c as Buffer).length;
    if (files.size) await duringSecond();
    files.set(p, n);
    json({ path: p, size: n });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const prev = wf.workerFilesNet.base;
  wf.workerFilesNet.base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  wf.reconcileWithoutDb(true);
  t.after(() => { wf.workerFilesNet.base = prev; wf.reconcileWithoutDb(false); server.closeAllConnections(); server.close(); });
  const w = (await d.workers.get(workerId))!;
  let dropped = -1;
  duringSecond = async () => { dropped = await wf.reconcileWorkerStore(d, w); };
  const part = (s: string) => ({ file: { size: s.length, open: () => Readable.from(Buffer.from(s)) }, sha256: createHash('sha256').update(s).digest('hex') });
  await saveArchive(d, 'worker', {
    userId: owner, dossierId: made.id, itemId, url: 'https://e.test/', at: new Date().toISOString(), channel: null, workerId,
    files: [{ format: 'pdf', ...part('pdf') }, { format: 'wacz', ...part('wacz') }],
  }, new AbortController().signal);
  assert.equal(dropped, 0);
  assert.equal(files.size, 2);
  files.set(`dsStalker/${made.id}/${itemId}/${newId()}.pdf`, 1);
  assert.equal(await wf.reconcileWorkerStore(d, w), 1, 'настоящая сирота убирается');
});

test('36: the file is closed when Google Drive refuses, breaks or the save is cancelled', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const accounts = new MemoryDriveAccounts();
  const secret = 'x'.repeat(32);
  await accounts.save({ userId: 'u', email: 'e', refreshToken: sealToken(secret, 'r'), folderId: 'root' });
  let onPut: () => Promise<Response> = async () => new Response('{}');
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes('/token')) return new Response(JSON.stringify({ access_token: 'a' }));
    if (init?.method === 'PUT') return onPut();
    if (String(url).includes('uploadType=resumable')) return new Response('', { headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?id=1' } });
    return new Response(JSON.stringify({ id: 'folder', files: [{ id: 'folder' }] }));
  }) as never;
  const drive = new HttpDriveStorage({ clientId: 'c', clientSecret: 's', tokenSecret: secret, folderName: 'f', timeoutMs: 1000, uploadTimeoutMs: 1000 } as never, accounts);
  const sources: Readable[] = [];
  const open = () => {
    const r = Readable.from((function* () { for (let i = 0; i < 64; i++) yield Buffer.alloc(65_536); })());
    sources.push(r);
    return r;
  };
  const upload = (signal: AbortSignal) => drive.upload('u', { dossierId: 'd', dossierTitle: 't', itemId: 'i' }, [{ format: 'pdf', name: 'n', mime: 'm', size: 64 * 65_536, sha256: '0', open }], signal);
  onPut = async () => { throw new Error('нет связи'); };
  await assert.rejects(upload(new AbortController().signal));
  onPut = async () => new Response('нет места', { status: 403 });
  await assert.rejects(upload(new AbortController().signal), /403/);
  const stop = new AbortController();
  onPut = async () => { stop.abort(); throw stop.signal.reason; };
  await assert.rejects(upload(stop.signal));
  assert.equal(sources.length, 3);
  assert.ok(sources.every((s) => s.destroyed));
});

/** Служба, у которой захват готов сразу; сохранение на Диск ждёт release. */
async function archiveSite() {
  const d = memory();
  const owner = await person(d, '1');
  const made = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const removed: string[] = [];
  let n = 0;
  const file = { size: 1, open: () => Readable.from([Buffer.from('x')]) };
  const waiting: Array<() => void> = [];
  Object.assign(d, {
    siteArchive: {
      start: async () => `ref${++n}`, remove: async (ref: string) => { removed.push(ref); }, channels: async () => [],
      poll: async () => ({ stage: 'done', parts: { pdf: { status: 'ok', error: null, file } } }),
    },
    drive: { status: async () => ({ email: 'e' }), upload: async () => { await new Promise<void>((r) => waiting.push(r)); return ['f'.repeat(20)]; }, trash: async () => {} },
  });
  initArchiveJobs(d, { pollIntervalMs: 1, jobTimeoutMs: 60_000, keepMs: 60_000, timeoutMs: 1000 } as never);
  const link = async () => {
    const id = newId();
    await d.dossiers.addItems(made.id, [{ id, type: 'link', url: `https://e.test/${id}`, title: '', kind: 'web', position: 0, createdAt: new Date().toISOString() }] as never, owner);
    return id;
  };
  const start = async (user: string, target: 'drive' | 'download') => {
    const itemId = await link();
    return startArchive(user, { dossierId: made.id, itemId, url: `https://e.test/${itemId}`, formats: ['pdf'], target });
  };
  return { d, owner, start, removed, waiting };
}

test('33: archives being saved do not take the capture places of others', async () => {
  const { d, start, waiting } = await archiveSite();
  const [a, b, c] = [await person(d, '2'), await person(d, '3'), await person(d, '4')];
  // Без прав на запись сохранение не дошло бы до Диска: ссылка «есть» в любом досье.
  d.dossiers.get = (async (id: string) => ({
    id, title: 'A', ownerId: a, visibility: 'shared', shares: [{ userId: b, role: 'editor' }], items: jobsItems.map((x) => ({ id: x, type: 'link', url: 'x' })),
  })) as never;
  const jobsItems: string[] = [];
  const views: Array<{ u: string; v: ReturnType<typeof startArchive> }> = [];
  for (const u of [a, a, b, b]) {
    const v = await start(u, 'drive');
    jobsItems.push(v.itemId);
    views.push({ u, v });
  }
  await until(() => waiting.length === 4);
  assert.ok(views.every(({ u, v }) => archiveJob(u, v.id)?.state === 'uploading'));
  const other = await start(c, 'download');
  assert.equal(other.state, 'queued');
  await assert.rejects(start(a, 'download'), /ARCHIVE_USER_BUSY/, 'предел на пользователя прежний');
  await until(() => archiveJob(c, other.id)?.state === 'done');
  for (const go of waiting) go();
  await until(() => views.every(({ u, v }) => archiveJob(u, v.id)?.state === 'done'));
});

test('35: a manual save is not dropped by dismissing, by newer jobs or by a stopping server', async () => {
  const { owner, start, removed, waiting } = await archiveSite();
  const job = await start(owner, 'download');
  await until(() => archiveJob(owner, job.id)?.state === 'done');
  assert.equal(saveArchiveJob(owner, job.id, 'drive').drive.status, 'uploading');
  assert.equal(dismissArchive(owner, job.id), false);
  for (let i = 0; i < 32; i++) {
    const next = await start(owner, 'download');
    await until(() => archiveJob(owner, next.id)?.state === 'done');
  }
  assert.equal(archiveJob(owner, job.id)?.drive.status, 'uploading', 'не вытеснено');
  assert.ok(!removed.includes('ref1') && removed.length >= 1);
  await until(() => waiting.length === 1);
  const last = await start(owner, 'download');
  await until(() => archiveJob(owner, last.id)?.state === 'done');
  const drained = drainArchives();
  assert.throws(() => saveArchiveJob(owner, last.id, 'drive'), /ARCHIVE_UNAVAILABLE/);
  assert.equal(archiveJob(owner, last.id)?.drive.status, 'none');
  waiting[0]!();
  await drained;
  assert.equal(archiveJob(owner, job.id)?.drive.status, 'saved');
  assert.ok(removed.includes('ref1'), 'после сохранения захват убран');
  assert.equal(dismissArchive(owner, job.id), true);
});
