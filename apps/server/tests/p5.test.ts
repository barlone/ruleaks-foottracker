import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { GraphEdge, newId, type DossierItem, type LinkArchive } from '@ft/shared';
import { GatewayError, type Deps, type WorkerRecord } from '../src/ports.ts';
import { losesText } from '../../web/src/components/mdRaw.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { dossiersRouter } = await import('../src/routers/dossiers.ts');
const { RemoteTasks } = await import('../src/tasks/remote.ts');
const { listSearchSteps } = await import('../src/search/listSearch.ts');
const { watchRound } = await import('../src/trackings/watch.ts');
const { archiveJob, cancelArchive, initArchiveJobs, startArchive } = await import('../src/archive/jobs.ts');

const memory = () => ({
  ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null, gateway: {},
  bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' },
}) as unknown as Deps;
const person = async (d: Deps, tgId: string) => (await d.users.upsertByTgId({ tgId, displayName: tgId })).id;
const context = (deps: Deps, id: string) => ({ deps, user: { id, settings: {}, access: { active: true } }, sessionId: 's', ip: 'test' }) as never;

test('an empty relation becomes the default one instead of blocking the whole graph', () => {
  const edge = (relation: string) => GraphEdge.parse({ id: newId(), source: newId(), target: newId(), relation }).relation;
  assert.equal(edge(''), 'связь');
  assert.equal(edge('  '), 'связь');
  assert.equal(edge('работает '), 'работает ');
});

test('editor text loss is noticed; renumbering and escaping are not a loss', () => {
  assert.ok(losesText('1. a\n\n   ```\n   код\n   ```', '1. a'));
  assert.ok(losesText('дом дом', 'дом'));
  assert.ok(losesText('a <b>x</b>', 'a **x**'));
  assert.ok(!losesText('1. a\n1. b', '1. a\n2. b'));
  assert.ok(!losesText('a_b < 5', 'a\\_b &lt; 5'));
});

test('revoked worker gets no task: what it claimed returns to the queue', async () => {
  const d = memory();
  const owner = await person(d, '1');
  const worker = await d.workers.create({ id: newId(), ownerId: owner, name: 'w', secretHash: 'x', createdBy: owner }) as WorkerRecord;
  worker.capabilities = ['gateway'];
  let opened = 0;
  const handler = { kind: 'k', capability: 'gateway', remote: true, open: async () => { opened++; return { state: 'done', progress: {} }; } };
  const remote = new RemoteTasks(d, [handler as never], () => {});
  const task = await d.tasks.create({ id: newId(), kind: 'k', ownerId: owner, params: {}, plan: [], progress: {} });
  await d.workers.revoke(worker.id);
  assert.deepEqual(await remote.claim(worker, 'boot', 1, () => false), []);
  assert.equal(opened, 0);
  assert.equal((await d.tasks.get(task.id))?.state, 'queued');
});

test('list search: rows of a cut answer are written, the source row is not marked as processed', async () => {
  const d = memory();
  const owner = await person(d, '1');
  const mark = newId();
  const phone = newId();
  const make = async (title: string, columns: unknown[]) => {
    const l = await d.lists.create({ ownerId: owner, title, descriptionMd: '' });
    return d.lists.saveColumns(l.id, l.version, columns as never);
  };
  const source = await make('s', [{ id: mark, title: 'ok', type: 'flag' }]);
  const target = await make('t', [{ id: phone, title: 'p', type: 'phones' }]);
  const rows = [newId(), newId()];
  await d.lists.addRows(source.id, rows.map((id) => ({ id, cells: {} })));
  await d.tasks.create({
    id: newId(), kind: 'list-search', ownerId: owner,
    params: { req: { sourceId: source.id, targetId: target.id, checks: [], markColumnId: mark }, cols: [{ id: phone, field: 'phones', type: 'phones' }] },
    plan: rows.map((id, i) => ({ id, pos: i + 1, queries: [{ kind: 'phone', value: '79990000000' }] })), progress: { total: 2, done: 0 },
  });
  const task = (await d.tasks.claim('r', ['list-search'], 1, 60_000, { ownerId: owner }))[0]!;
  const run = await listSearchSteps(d).open(task);
  assert.ok('next' in run);
  const body = (truncated: boolean, n: string) => ({ outcomes: [{ ok: true, body: { job: { state: 'done', truncated, leaks: [{ leak: 'l', tuples: [{ phones: [n] }] }] } } }] });
  assert.equal(await run.apply(0, body(true, '79990000001')), null);
  assert.equal(await run.apply(1, body(false, '79990000002')), null);
  const p = run.progress() as { truncated: number; marked: number; written: number };
  assert.deepEqual([p.truncated, p.marked, p.written], [1, 1, 2]);
  assert.deepEqual((await d.lists.get(source.id))!.rows.map((r) => r.cells[mark] ?? ''), ['', '1']);
});

test('trackings watch: refused users do not stop the round; after an outage it goes on from the next user', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const asked: string[] = [];
  let error: (id: string) => Error | null = () => null;
  const d = memory();
  Object.assign(d, {
    users: { withToken: async () => ids.map((id) => ({ id, tgId: id })), get: async () => null },
    bot: { getApiToken: async (tg: string) => tg },
    notifier: { notify: async () => {} },
    gateway: { trackingChanges: async (id: string) => { asked.push(id); const e = error(id); if (e) throw e; return []; } },
  });
  const round = async () => { asked.length = 0; await watchRound(d, '', () => {}); return asked.join(''); };
  error = (id) => ('abcd'.includes(id) ? new GatewayError('нет', '401') : null);
  assert.equal(await round(), 'abcde');
  error = (id) => ('abc'.includes(id) ? new GatewayError('не ответил') : null);
  assert.equal(await round(), 'abc');
  assert.equal(await round(), 'deabc', 'следующая проверка начинается с тех, до кого не дошло');
  error = () => null;
  assert.equal((await round()).length, 5);
});

test('cancelled capture stays cancelled even if the service answers afterwards', async () => {
  const d = memory();
  const polls: ((v: unknown) => void)[] = [];
  let removed = 0;
  const file = { size: 1, open: () => Readable.from([Buffer.from('x')]) };
  d.siteArchive = { start: async () => 'ref', poll: () => new Promise((r) => polls.push(r)), remove: async () => { removed++; }, channels: async () => [] } as never;
  initArchiveJobs(d, { pollIntervalMs: 1, jobTimeoutMs: 60_000, keepMs: 60_000, timeoutMs: 1000 } as never);
  const start = (url: string) => startArchive('u', { dossierId: 'd', itemId: 'i', url, formats: ['pdf'] });
  const job = start('https://a.test');
  assert.equal(start('https://a.test').id, job.id);
  const other = start('https://b.test');
  assert.notEqual(other.id, job.id, 'новый адрес той же ссылки — другой захват');
  cancelArchive('u', other.id);
  while (!polls.length) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cancelArchive('u', job.id));
  for (const answer of polls) answer({ stage: 'capturing', parts: { pdf: { status: 'ok', error: null, file } } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(archiveJob('u', job.id)?.state, 'cancelled');
  assert.ok(removed >= 1);
});

test('archive remembers the page it was taken from when the link address changes', async () => {
  const d = memory();
  const owner = await person(d, '1');
  const api = dossiersRouter.createCaller(context(d, owner));
  const created = await api.create({ title: 'x', kind: 'person' } as never);
  const at = '2026-01-01T00:00:00.000Z';
  const link = { id: newId(), position: 0, createdAt: at, type: 'link', kind: 'web', url: 'https://old.test/', platform: 'web' } as unknown as DossierItem;
  const archive: LinkArchive = { id: newId(), at, by: owner, files: [{ format: 'pdf', driveFileId: 'f'.repeat(20), name: 'a.pdf', size: 1, sha256: 'a'.repeat(64) }] };
  await d.dossiers.addItems(created.id, [{ ...link, archives: [archive] } as DossierItem], owner);
  const edit = async (patch: object) => {
    const item = (await d.dossiers.get(created.id))!.items[0]!;
    await api.updateItem({ id: created.id, item: { ...item, ...patch } as DossierItem });
    return ((await d.dossiers.get(created.id))!.items[0] as { archives?: LinkArchive[] }).archives?.map((a) => a.url);
  };
  assert.deepEqual(await edit({ title: 'x' }), [undefined]);
  assert.deepEqual(await edit({ url: 'https://new.test/' }), ['https://old.test/']);
  assert.deepEqual(await edit({ url: 'https://third.test/' }), ['https://old.test/']);
});
