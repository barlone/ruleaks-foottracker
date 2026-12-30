import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { newId, pindexClassColor, pindexColor } from '@ft/shared';
import type { Deps, WorkerRecord } from '../src/ports.ts';

// Расчёт PIndex по комментариям результата поиска в Telegram: оценка каждого комментария хранится со снимком.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
process.env.FT_CONFIG_WORKERS = 'true';
const { memoryStore, pgAtomic } = await import('../src/deps.ts');
const { PINDEX_BATCH, cancelPindex, ratingOnSite } = await import('../src/search/pindex.ts');
const { PINDEX_SEARCH_KIND, currentPindexSearch, pindexSearchSteps, startPindexSearch } = await import('../src/search/pindexSearch.ts');
const { PgSearches } = await import('../src/adapters/postgres/searches.ts');
const { PgTasks } = await import('../src/adapters/postgres/tasks.ts');
const { PgUsers } = await import('../src/adapters/postgres/users.ts');
const { RemoteTasks } = await import('../src/tasks/remote.ts');
const { Runner } = await import('../src/tasks/runner.ts');

const groups = [{ grp_id: 1, name: 'красная', color: 255 }, { grp_id: 3, name: 'обычная', color: 16777215 }];
const comment = (msg_id: number, grp_id = 3, text = 'текст комментария') => ({ msg_id, r2msg_id: 0, grp_id, usr_id: 1, dt: '', url: '', r2text: '', text });
const rated = (...cls: (number | null)[]) => ({ outcomes: cls.map((c) => ({ ok: true, class: c })) });

async function setup(comments: unknown[] = [comment(1, 1), comment(1), comment(2, 3, ' '), comment(3)], patch: { kind?: string; state?: 'done' | 'failed' } = {}, over: Partial<Deps> = {}) {
  const d = {
    ...memoryStore(null), soloUserId: 'solo', notifier: null,
    bot: { getAccess: async () => ({ active: true }) },
    gateway: { start: async () => assert.fail('шлюз не нужен: тексты берутся из снимка') },
    ...over,
  } as unknown as Deps;
  const user = { id: (await d.users.upsertByTgId({ tgId: '1', displayName: 'u' })).id };
  const job = await d.searches.create({
    userId: user.id, section: 'tg', kind: 'comments', query: '1', deep: false, params: { tgid: '1' }, state: 'done', error: null, candidates: null,
    result: { job: { groups, comments } }, startedAt: new Date().toISOString(), gatewayJobId: null, gatewayService: 'tgcmnts', ...patch,
  });
  const mem = memoryStore(null).workers;
  d.workers = mem;
  const worker = await mem.create({ id: newId(), ownerId: user.id, name: 'w', secretHash: 'x', createdBy: user.id }) as WorkerRecord;
  await mem.seen(worker.id, { capabilities: ['pindex'], slots: 1, version: '1', platform: 't' });
  worker.capabilities = ['pindex'];
  const remote = new RemoteTasks(d, [pindexSearchSteps(d)], () => {});
  return {
    d, user, job, worker, remote,
    start: () => startPindexSearch(d, user, job.id),
    claim: async () => (await remote.claim(worker, 'boot-boot', 1, () => false))[0]!,
    result: (taskId: string, seq: number, r: unknown) => remote.result(worker, 'boot-boot', taskId, seq, r),
    marks: () => d.searches.pindex(job.id, user.id),
    current: async () => (await currentPindexSearch(d, user.id))!,
  };
}

test('every comment keeps the class of the model, the sum counts the group colour', async () => {
  const s = await setup();
  const view = await s.start();
  assert.deepEqual([view.state, view.searchId, view.total], ['queued', s.job.id, 3], 'комментарий без текста не оценивается');
  await assert.rejects(s.start(), /PINDEX_BUSY/);
  const task = await s.claim();
  assert.deepEqual(task.unit, { seq: 0, total: 1, work: { texts: Array(3).fill('текст комментария'), maxFails: 1 } });
  assert.equal(await s.marks(), null);
  assert.equal((await s.result(task.taskId, 0, rated(1, -3, null))).state, 'done');
  // Одинаковый msg_id в разных группах — разные комментарии.
  assert.deepEqual(await s.marks(), { sum: 0, total: 3, rated: 2, marks: { '1:1': 1, '3:1': -3 } });
  assert.equal((await s.current()).job!.state, 'done');
  assert.equal(await s.d.searches.pindex(s.job.id, newId()), null, 'чужой расчёт не виден');
  const kept = (await s.d.searches.get(s.job.id, s.user.id))!;
  assert.deepEqual(kept.result, { job: { groups, comments: [comment(1, 1), comment(1), comment(2, 3, ' '), comment(3)] } }, 'снимок не меняется');
});

test('marks of the earlier steps survive to the end, also when the site reopens the task', async () => {
  const s = await setup(Array.from({ length: PINDEX_BATCH + 2 }, (_, i) => comment(i)));
  await s.start();
  const task = await s.claim();
  assert.equal((await s.result(task.taskId, 0, rated(...Array(PINDEX_BATCH).fill(2)))).state, 'continue');
  // Сайт перезапущен: ход читается из задания.
  const again = new RemoteTasks(s.d, [pindexSearchSteps(s.d)], () => {});
  assert.equal((await again.result(s.worker, 'boot-boot', task.taskId, 1, rated(0, -1))).state, 'done');
  const p = (await s.marks())!;
  assert.deepEqual([p.sum, p.rated, Object.keys(p.marks).length], [2 * PINDEX_BATCH - 1, PINDEX_BATCH + 2, PINDEX_BATCH + 2]);
  assert.deepEqual([p.marks['3:0'], p.marks[`3:${PINDEX_BATCH}`], p.marks[`3:${PINDEX_BATCH + 1}`]], [2, 0, -1]);
});

test('a failure, a cancel or a cleared history leaves no marks', async () => {
  const failed = await setup();
  await failed.start();
  let task = await failed.claim();
  await failed.result(task.taskId, 0, { outcomes: [...rated(1, 1).outcomes, { ok: false, error: 'Сервис PIndex не ответил вовремя' }] });
  assert.match((await failed.current()).job!.error!, /не ответил вовремя/);
  assert.equal(await failed.marks(), null);

  const cancelled = await setup();
  const view = await cancelled.start();
  task = await cancelled.claim();
  assert.equal(await cancelPindex(cancelled.d, cancelled.user.id, view.id), false, 'чужим видом задания не отменяется');
  assert.equal(await cancelPindex(cancelled.d, cancelled.user.id, view.id, PINDEX_SEARCH_KIND), true);
  assert.equal((await cancelled.result(task.taskId, 0, rated(1, 1, 1))).state, 'cancel');
  assert.equal(await cancelled.marks(), null);

  const cleared = await setup();
  await cleared.start();
  task = await cleared.claim();
  await cleared.d.searches.clear(cleared.user.id, 'tg');
  await cleared.result(task.taskId, 0, rated(1, 1, 1));
  assert.match((await cleared.current()).job!.error!, /удалён из истории/);
});

test('refusals at the start', async () => {
  await assert.rejects((await setup(undefined, { kind: 'likes' })).start(), /PINDEX_BAD_SEARCH/);
  await assert.rejects((await setup(undefined, { state: 'failed' })).start(), /PINDEX_BAD_SEARCH/);
  await assert.rejects((await setup([comment(1, 1, '')])).start(), /PINDEX_NO_TEXTS/);
  const s = await setup();
  await assert.rejects(startPindexSearch(s.d, { id: newId() }, s.job.id), /NOT_FOUND/);
  await s.d.workers.seen(s.worker.id, { capabilities: ['gateway'], slots: 1, version: '1', platform: 't' });
  await assert.rejects(s.start(), /PINDEX_NO_WORKER/);
  assert.equal((await s.current()).available, false);
});

test('without a worker the site closes the task', async () => {
  const s = await setup();
  const view = await s.start();
  await s.claim();
  await s.d.tasks.release(`worker:${s.worker.id}:boot-boot`);
  const site = new Runner(s.d, [ratingOnSite(PINDEX_SEARCH_KIND)], () => {});
  try {
    await site.tick();
    for (let i = 0; i < 200 && (await s.d.tasks.get(view.id))!.state !== 'failed'; i++) await new Promise((r) => setTimeout(r, 5));
    assert.match((await s.current()).job!.error!, /воркер занят другим заданием или пропал/);
  } finally {
    await site.stop();
  }
});

test('colours: the class of a text and the PIndex of a user share one scale', () => {
  assert.deepEqual([-500, -499, -100, -99, -1, 0, 1, 99, 100, 499, 500].map((n) => pindexColor(String(n))),
    [-3, -2, -2, -1, -1, 0, 1, 1, 2, 2, 3].map(pindexClassColor));
});

test('PostgreSQL: marks are written together with the task', { skip: !process.env.FT_TEST_PG_BIN }, async () => {
  const { cluster } = await import('./cluster.ts');
  const { pool, close } = await cluster(process.env.FT_TEST_PG_BIN!);
  try {
    const over = { users: new PgUsers(pool), searches: new PgSearches(pool), tasks: new PgTasks(pool), atomic: pgAtomic(pool) } as unknown as Partial<Deps>;
    const s = await setup(undefined, {}, over);
    await s.start();
    let task = await s.claim();
    assert.equal((await s.result(task.taskId, 0, rated(1, -3, null))).state, 'done');
    assert.deepEqual(await s.marks(), { sum: 0, total: 3, rated: 2, marks: { '1:1': 1, '3:1': -3 } });
    // Пересчёт отменён — прежний расчёт на месте.
    const view = await s.start();
    task = await s.claim();
    await cancelPindex(s.d, s.user.id, view.id, PINDEX_SEARCH_KIND);
    assert.equal((await s.result(task.taskId, 0, rated(3, 3, 3))).state, 'cancel');
    assert.equal((await s.marks())!.sum, 0);
    assert.equal(await s.d.searches.pindex(s.job.id, newId()), null);
    await s.d.searches.clear(s.user.id, 'tg');
    assert.equal(await s.marks(), null);
  } finally {
    await close();
  }
});
