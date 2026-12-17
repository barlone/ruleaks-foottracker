import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { LIST_MAX_CELL, LIST_MAX_ROWS, listCellCut, newId } from '@ft/shared';
import { HttpDriveStorage, sealToken } from '../src/adapters/http/drive.ts';
import { MemoryDriveAccounts } from '../src/adapters/memory/drive.ts';
import { initArchiveStore, storeMedia } from '../src/archive/store.ts';
import { TempFiles } from '../src/archive/temp.ts';
import { domainDns, type DnsResolver } from '../src/email/dns.ts';
import { checkMailbox } from '../src/email/smtp.ts';
import { exportInvestigation } from '../src/export/build.ts';
import { applyPackage, previewPackage } from '../src/export/import.ts';
import { replaceLinks } from '../src/export/links.ts';
import { readPackage } from '../src/export/read.ts';
import { spiderDal } from '../src/google/dal.ts';
import { readBytes } from '../src/pages/outbound.ts';
import type { Deps } from '../src/ports.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { dossiersRouter } = await import('../src/routers/dossiers.ts');
const { listsRouter } = await import('../src/routers/lists.ts');
const { listSearchSteps } = await import('../src/search/listSearch.ts');
const { checkTrackings, dropGone } = await import('../src/trackings/changes.ts');

const ctx = { timeoutMs: 1000, signal: new AbortController().signal };
function memory(t: TestContext) {
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' }, gateway: {},
  } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  return d;
}
const user = async (d: Deps, tgId: string) => (await d.users.upsertByTgId({ tgId, username: null, displayName: tgId })).id;
const as = (d: Deps, id: string) => ({ deps: d, user: { id, settings: {}, access: { active: true } }, sessionId: 's', ip: 'test' }) as never;

async function listTask(d: Deps, owner: string) {
  const phone = newId();
  const source = await d.lists.create({ ownerId: owner, title: 's', descriptionMd: '' });
  const made = await d.lists.create({ ownerId: owner, title: 't', descriptionMd: '' });
  const target = await d.lists.saveColumns(made.id, made.version, [{ id: phone, title: 'p', type: 'phones' }]);
  await d.tasks.create({
    id: newId(), kind: 'list-search', ownerId: owner,
    params: { req: { sourceId: source.id, targetId: target.id, checks: [] }, cols: [{ id: phone, field: 'phones', type: 'phones' }] },
    plan: [{ id: newId(), pos: 1, queries: [{ kind: 'phone', value: '79990000000' }] }], progress: { total: 1, done: 0 },
  });
  const claim = async (runner: string, lease: number) => (await d.tasks.claim(runner, ['list-search'], 1, lease, { ownerId: owner }))[0]!;
  const answer = { outcomes: [{ ok: true, body: { job: { state: 'done', leaks: [{ leak: 'l', tuples: [{ tuple: 1, phones: ['79990000001'] }, { tuple: 2, phones: ['79990000002'] }] }] } } }] };
  return { target, claim, answer };
}

test('32: a row that does not fit into the results list is left for the next run whole', async (t) => {
  const d = memory(t);
  const { target, claim, answer } = await listTask(d, await user(d, '8001'));
  await d.lists.addRows(target.id, Array.from({ length: LIST_MAX_ROWS - 1 }, () => ({ id: newId(), cells: {} })));
  const run = await listSearchSteps(d).open(await claim('r', 60_000));
  assert.ok('next' in run);
  assert.equal((await run.apply(0, answer))?.state, 'failed');
  const p = run.progress() as { done: number; written: number; lastRow?: number };
  assert.deepEqual([p.done, p.written, p.lastRow ?? null], [0, 0, null]);
  assert.equal((await d.lists.head(target.id))!.rowCount, LIST_MAX_ROWS - 1);
});

test('33: whoever lost the task writes nothing', async (t) => {
  const d = memory(t);
  const { target, claim, answer } = await listTask(d, await user(d, '8002'));
  const stale = await listSearchSteps(d).open(await claim('old', -1));
  const fresh = await listSearchSteps(d).open(await claim('new', 60_000));
  assert.ok('next' in stale && 'next' in fresh);
  await assert.rejects(stale.apply(0, answer), /TASK_LOST/);
  assert.equal((await d.lists.head(target.id))!.rowCount, 0);
  assert.equal(await fresh.apply(0, answer), null);
  assert.equal((await d.lists.head(target.id))!.rowCount, 2);
});

test('35, 42.2: files of a removed item are found by the storage; an abandoned reserve is not active', async (t) => {
  const d = memory(t);
  const root = await mkdtemp(join(tmpdir(), 'ft-p8-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initArchiveStore(d, root, () => {});
  const owner = await user(d, '8003');
  await d.archiveStore.setQuota([owner], 1024 ** 2, owner);
  const made = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const [parent, child] = [newId(), newId()];
  const at = new Date().toISOString();
  await d.dossiers.addItems(made.id, [
    { id: parent, type: 'attribute', key: 'names', label: 'ФИО', value: 'И', position: 0, createdAt: at },
    { id: child, type: 'attribute', key: 'bdays', label: 'ДР', value: '01.01.2000', position: 1, createdAt: at, parentId: parent },
  ] as never, owner);
  // Файл учтён за элементом, хотя в самом элементе записи о нём нет (как у архива, записанного в ту же минуту).
  const bytes = Buffer.from('%PDF-1.7 test');
  const stored = await storeMedia(d, owner, { dossierId: made.id, itemId: parent }, Readable.from([bytes]), bytes.length);
  assert.deepEqual(await readdir(join(root, owner)), [`${stored.id}.pdf`]);
  const after = await dossiersRouter.createCaller(as(d, owner)).removeItem({ id: made.id, itemId: parent });
  assert.deepEqual(after.items.map((i) => [i.id, (i as { parentId?: string }).parentId]), [[child, undefined]]);
  assert.deepEqual([await readdir(join(root, owner)), (await d.archiveStore.usage(owner)).used], [[], 0]);

  const temp = new TempFiles(join(root, 'x'));
  temp.begin(['a']);
  assert.equal(await temp.abandoned('a', temp.owner, new Date()), false);
  temp.end(['a']);
  assert.equal(await temp.abandoned('a', temp.owner, new Date()), true);
});

test('36: a repeated load counts only the new rows; a cut cell is noticed', async (t) => {
  const d = memory(t);
  const owner = await user(d, '8004');
  const list = await d.lists.create({ ownerId: owner, title: 'l', descriptionMd: '' });
  const rows = Array.from({ length: LIST_MAX_ROWS }, () => ({ id: newId(), cells: {} }));
  await d.lists.addRows(list.id, rows.slice(0, -1));
  const api = listsRouter.createCaller(as(d, owner));
  await api.addRows({ id: list.id, rows: rows.slice(-1000) });
  assert.equal((await d.lists.head(list.id))!.rowCount, LIST_MAX_ROWS);
  await assert.rejects(api.addRows({ id: list.id, rows: [{ id: newId(), cells: {} }] }), /LIST_ROWS_LIMIT/);

  const long = 'a'.repeat(LIST_MAX_CELL + 1);
  assert.deepEqual([listCellCut('text', long), listCellCut('text', ` ${long.slice(1)} `), listCellCut('flag', long)], [true, false, false]);
  assert.equal(listCellCut('textlist', Array.from({ length: 700 }, (_, i) => i).join(';')), true);
  assert.equal(listCellCut('textlist', 'a;'.repeat(1500)), false);
});

test('39: a captcha stops the Digital Asset Links crawl; a cancelled mailbox check connects nowhere', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let asked = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    asked++;
    if (asked === 1) {
      const statements = Array.from({ length: 40 }, (_, i) => ({ target: { web: { site: `https://s${i}.example.` } } }));
      return new Response(JSON.stringify({ statements }));
    }
    if (String(url).includes('s3.')) return new Response(null, { status: 302, headers: { location: 'https://www.google.com/sorry/index' } });
    await new Promise((r) => setTimeout(r, 20));
    init.signal?.throwIfAborted();
    return new Response('{}');
  }) as never;
  const run = spiderDal({ kind: 'site', host: 'www.example.org', http: false } as never, 'q', ctx as never, () => {});
  await assert.rejects(run, (e: { code?: string }) => e.code === 'BLOCKED');
  await new Promise((r) => setTimeout(r, 60));
  // Исходный сайт и пять одновременных запросов первого круга; остальные 35 не ушли.
  assert.equal(asked, 6);

  let connected = 0;
  const server = net.createServer((s) => { connected++; s.destroy(); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const stop = new AbortController();
  const dns = { exists: true, nullMx: false, mx: [{ host: 'mx.example.org', priority: 1 }], a: [] };
  await assert.rejects(checkMailbox('a@example.org', 'example.org', dns as never, {
    helo: 'h', from: 'f@example.org', timeoutMs: 1000, port: (server.address() as net.AddressInfo).port, signal: stop.signal, log: () => {},
    resolve: async () => { stop.abort(new Error('cancelled')); return ['127.0.0.1']; },
  } as never), /cancelled/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(connected, 0);
});

test('41: the mail server reply does not reach the log', async (t) => {
  const replies = ['250 ok', '250 ok', '550 5.1.1 <secret@example.org> user unknown', '221 bye'];
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.write('220 hi\r\n');
    s.on('data', () => { s.write(`${replies.shift() ?? '221 bye'}\r\n`); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const log: string[] = [];
  const dns = { exists: true, nullMx: false, mx: [{ host: 'mx.example.org', priority: 1 }], a: [] };
  const r = await checkMailbox('secret@example.org', 'example.org', dns as never, {
    helo: 'h', from: 'f@example.org', timeoutMs: 1000, port: (server.address() as net.AddressInfo).port, signal: ctx.signal, log: (m: string) => log.push(m), resolve: async () => ['127.0.0.1'],
  } as never);
  assert.deepEqual([r.verdict, r.code], ['missing', 550]);
  assert.equal(log.join('\n').includes('secret'), false);
});

test('41: a subdomain without DMARC follows its parent domain', async () => {
  const asked: string[] = [];
  const look = (records: Record<string, string | Error>) => domainDns('mail.dept.example.org', ctx, {
    resolveMx: async () => [], resolve4: async () => ['192.0.2.1'], resolve6: async () => [], resolveNs: async () => [], cancel: () => {},
    resolveTxt: async (h: string) => {
      asked.push(h);
      const r = records[h];
      if (r instanceof Error) throw r;
      if (r === undefined) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return [[r]];
    },
  } as unknown as DnsResolver);
  const view = async (records: Record<string, string | Error>) => { const r = await look(records); return [r.dmarcPolicy, r.dmarcDomain, r.spoofable]; };
  assert.deepEqual(await view({ '_dmarc.example.org': 'v=DMARC1; p=reject' }), ['reject', 'example.org', false]);
  assert.deepEqual(await view({ '_dmarc.example.org': 'v=DMARC1; p=reject; sp=none' }), ['none', 'example.org', true]);
  assert.deepEqual(await view({ '_dmarc.mail.dept.example.org': 'v=DMARC1; p=none; sp=reject', '_dmarc.example.org': 'v=DMARC1; p=reject' }), ['none', null, true]);
  assert.deepEqual(await view({ '_dmarc.dept.example.org': Object.assign(new Error('t'), { code: 'ETIMEOUT' }) }), [null, null, null]);
  assert.deepEqual(await view({}), [null, null, true]);
  assert.equal(asked.includes('_dmarc.org'), false);
});

test('40: the app folder is not written into a connection that is gone', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const accounts = new MemoryDriveAccounts();
  const secret = 'x'.repeat(32);
  await accounts.save({ userId: 'u', email: 'e', refreshToken: sealToken(secret, 'r'), folderId: null });
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes('/token')) return new Response(JSON.stringify({ access_token: 'a' }));
    await accounts.remove('u');
    return new Response(JSON.stringify({ id: 'folder' }));
  }) as never;
  const drive = new HttpDriveStorage({ clientId: 'c', clientSecret: 's', tokenSecret: secret, folderName: 'f', timeoutMs: 1000 } as never, accounts);
  await assert.rejects(drive.upload('u', { dossierId: 'd', dossierTitle: 't', itemId: 'i' }, [], ctx.signal), (e: { code?: string }) => e.code === 'NOT_CONNECTED');
  assert.equal(await accounts.get('u'), null);
});

test('42.3, 42.5: an import with odd dates and bracketed dossier names', async (t) => {
  const d = memory(t);
  const [owner, importer] = [await user(d, '8005'), await user(d, '8006')];
  const dossier = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'Иванов [ОПГ]', summaryMd: '' });
  const made = await d.investigations.create({ ownerId: owner, title: 'I', descriptionMd: `[@Иванов [ОПГ]](/dossiers/${dossier.id}) и [@Чужой \\[x\\] [y]](/dossiers/${newId()})` } as never);
  await d.investigations.saveGraph(made.id, made.version, [{ id: newId(), type: 'person', label: 'n', dossierId: dossier.id, parentId: null, props: {}, position: { x: 0, y: 0 } }] as never, []);
  await d.investigations.upsertFact(made.id, { id: newId(), textMd: 'f', occurredAt: null, sources: [], nodeIds: [], createdAt: new Date().toISOString() }, owner);
  const full = (await d.investigations.get(made.id))!;
  const zip = await exportInvestigation(d, owner, full, { id: made.id, author: '', note: '', password: '', options: { editable: true } } as never);
  const pkg = await readPackage(Buffer.from(zip.data, 'base64'), '');
  assert.equal(pkg.investigation!.descriptionMd, '[@Иванов [ОПГ]](ft:d1) и @Чужой \\[x\\] [y]');
  Object.assign(pkg.investigation!.facts[0]!, { createdAt: 'abc', occurredAt: '1 Jan 2020 00:00 GMT' });
  const { id } = await applyPackage(d, importer, pkg, await previewPackage(d, importer, pkg));
  const got = (await d.investigations.get(id))!;
  assert.match(got.descriptionMd, /^\[@Иванов \[ОПГ\]\]\(\/dossiers\/[0-9a-f-]{36}\) и /);
  assert.equal(got.facts[0]!.occurredAt, '2020-01-01T00:00:00.000Z');
  assert.ok(Number.isFinite(Date.parse(got.facts[0]!.createdAt)));

  const started = Date.now();
  replaceLinks('['.repeat(200_000) + '](x)'.repeat(20_000), /\]\((x)\)/g, () => null);
  assert.ok(Date.now() - started < 2000);
});

test('42.6: a change of a tracking removed elsewhere is dropped', async (t) => {
  const d = memory(t);
  const id = await user(d, '8007');
  await d.users.updateSettings(id, { trackedAttrs: { 1: 'a', 2: 'b' } }, []);
  const before = { 1: 'a', 2: 'b' };
  await d.users.updateSettings(id, { trackedAttrs: { ...before, 3: 'c' } }, []);
  await dropGone(d, id, before, new Set(['1']));
  assert.deepEqual((await d.users.get(id))!.settings.trackedAttrs, { 1: 'a', 3: 'c' });
  const gateway = { trackingChanges: async () => [], trackings: async () => [] };
  assert.deepEqual((await checkTrackings({ users: d.users, gateway } as never, id, 'token')).map((c) => c.tgid), ['1', '3']);
});

test('42.7: a body over the limit is dropped before it is read whole', async () => {
  let pulled = 0;
  const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(1000)); } });
  assert.equal(await readBytes(new Response(endless), 5000), null);
  assert.ok(pulled < 10);
  assert.equal((await readBytes(new Response('abc'), 3))!.toString(), 'abc');
});
