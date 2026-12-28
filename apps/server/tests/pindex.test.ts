import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { newId, pindexScore, pindexTexts, type ListColumn } from '@ft/shared';
import type { Deps, WorkerRecord } from '../src/ports.ts';

// Расчёт PIndex для ячейки списка: правила суммы (как в d.s.Stalker для Windows), запуск, шаги воркера, запись итога.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
process.env.FT_CONFIG_WORKERS = 'true';
const { memoryStore } = await import('../src/deps.ts');
const { PINDEX_BATCH, cancelPindex, currentPindex, pindexOnSite, pindexSteps, startPindex } = await import('../src/search/pindex.ts');
const { RemoteTasks } = await import('../src/tasks/remote.ts');
const { Runner } = await import('../src/tasks/runner.ts');

const [TG, PI] = [newId(), newId()];
const COLUMNS = [{ id: TG, title: '', type: 'tgids' }, { id: PI, title: '', type: 'pindex' }] as ListColumn[];
const groups = [{ grp_id: 1, name: 'красная', color: 255 }, { grp_id: 2, name: 'зелёная', color: 12639424 }, { grp_id: 3, name: 'обычная', color: 16777215 }];
const comment = (grp_id: number, text = 'текст комментария') => ({ msg_id: 1, r2msg_id: 0, grp_id, usr_id: 1, dt: '', url: '', r2text: '', text });
const rated = (...cls: (number | null)[]) => ({ outcomes: cls.map((c) => ({ ok: true, class: c, confidence: 0.9, version: 1 })) });

async function setup(comments: unknown[] = [comment(1), comment(2), comment(3)], capabilities = ['pindex']) {
  const asked: unknown[] = [];
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' },
    gateway: { start: async (...a: unknown[]) => { asked.push(a); return { state: 'done', jobId: '1', result: { job: { state: 'done', groups, comments } } }; } },
  } as unknown as Deps;
  const user = { id: (await d.users.upsertByTgId({ tgId: '1', displayName: 'u' })).id, tgId: '1' };
  const list = await d.lists.create({ ownerId: user.id, title: 'l', descriptionMd: '', columns: COLUMNS });
  const rowId = newId();
  await d.lists.addRows(list.id, [{ id: rowId, cells: { [TG]: '1143789744' } }]);
  const worker = await d.workers.create({ id: newId(), ownerId: user.id, name: 'w', secretHash: 'x', createdBy: user.id }) as WorkerRecord;
  await d.workers.seen(worker.id, { capabilities, slots: 1, version: '1', platform: 't' });
  worker.capabilities = capabilities;
  const input = { listId: list.id, rowId, tgColumnId: TG, columnId: PI };
  const cell = async () => (await d.lists.row(list.id, rowId))?.cells[PI];
  const remote = new RemoteTasks(d, [pindexSteps(d)], () => {});
  const claim = async () => (await remote.claim(worker, 'boot-boot', 1, () => false))[0]!;
  return { d, user, list, rowId, worker, input, cell, remote, claim, asked, start: () => startPindex(d, user, input) };
}

test('score: a group colour amplifies only a class of its own sign', () => {
  // красная +2, розовая +1, светло-зелёная −1, зелёная −2 — как в TDM.CalculatePIndex.
  const boost = (color?: number) => pindexTexts([comment(1)], [{ grp_id: 1, color }])[0]!.boost;
  assert.deepEqual([255, 8421631, 12639424, 65280, 16777215, undefined].map(boost), [2, 1, -1, -2, 0, 0]);
  assert.deepEqual([pindexScore(1, 2), pindexScore(-1, 2), pindexScore(-1, -2), pindexScore(2, -2), pindexScore(0, 2), pindexScore(null, 2)], [3, -1, -3, 2, 0, 0]);
  assert.equal(pindexTexts([comment(1, ' '), comment(9)], []).length, 1, 'без текста — не оценивается, неизвестная группа — без поправки');
});

test('a worker rates the comments, the site writes the sum into the cell', async () => {
  const s = await setup();
  const view = await s.start();
  assert.deepEqual([view.state, view.total, view.tgid], ['queued', 3, '1143789744']);
  assert.deepEqual(s.asked, [['token', '/tgcmnts/v1/comments.get', { tgid: '1143789744' }]]);
  await assert.rejects(s.start(), /PINDEX_BUSY/);
  const job = await s.claim();
  assert.equal(job.capability, 'pindex');
  assert.deepEqual(job.context, {}, 'токен шлюза воркеру не нужен и не уходит');
  assert.deepEqual(job.unit, { seq: 0, total: 1, work: { texts: Array(3).fill('текст комментария'), maxFails: 1 } });
  assert.equal(await s.cell(), undefined);
  // красная: 1 + 2; зелёная: −1 − 1; обычная: модель не уверена.
  assert.equal((await s.remote.result(s.worker, 'boot-boot', job.taskId, 0, rated(1, -1, null))).state, 'done');
  assert.equal(await s.cell(), '1');
  const done = (await currentPindex(s.d, s.user.id))!.job!;
  assert.deepEqual([done.state, done.sum, done.rated, done.done, done.value], ['done', 1, 2, 3, '1']);
});

test('many comments go in steps; the sum is kept between them', async () => {
  const s = await setup(Array.from({ length: PINDEX_BATCH + 1 }, () => comment(3)));
  await s.start();
  const job = await s.claim();
  const next = await s.remote.result(s.worker, 'boot-boot', job.taskId, 0, rated(...Array(PINDEX_BATCH).fill(-1)));
  assert.equal(next.state, 'continue');
  const units = [job.unit, next.state === 'continue' ? next.unit : undefined];
  assert.deepEqual(units.map((u) => [u?.seq, u?.total]), [[0, 2], [1, 2]], 'воркер знает, сколько всего шагов');
  assert.equal(await s.cell(), undefined, 'промежуточная сумма не пишется');
  assert.equal((await s.remote.result(s.worker, 'boot-boot', job.taskId, 1, rated(-1))).state, 'done');
  assert.equal(await s.cell(), String(-(PINDEX_BATCH + 1)), 'сумма целиком, без предела');
  assert.equal((await currentPindex(s.d, s.user.id))!.job!.sum, -(PINDEX_BATCH + 1));
});

test('a failed text or a changed row stops the calculation, the cell stays as it was', async () => {
  const failed = await setup();
  await failed.start();
  let job = await failed.claim();
  await failed.remote.result(failed.worker, 'boot-boot', job.taskId, 0, { outcomes: [...rated(3).outcomes, { ok: false, error: 'Сервис PIndex не ответил вовремя' }, null] });
  assert.match((await currentPindex(failed.d, failed.user.id))!.job!.error!, /остановлен: Сервис PIndex не ответил вовремя/);
  assert.equal(await failed.cell(), undefined);

  const edited = await setup();
  await edited.start();
  job = await edited.claim();
  await edited.d.lists.setCells(edited.list.id, [{ rowId: edited.rowId, columnId: TG, value: '555555555' }]);
  await edited.remote.result(edited.worker, 'boot-boot', job.taskId, 0, rated(3, 3, 3));
  assert.match((await currentPindex(edited.d, edited.user.id))!.job!.error!, /Строку или колонки/);
  assert.equal(await edited.cell(), undefined, 'чужой PIndex к новому ID не попал');
});

test('a cancelled calculation writes nothing, even if its last step was already being rated', async () => {
  const s = await setup();
  const view = await s.start();
  const job = await s.claim();
  assert.equal(await cancelPindex(s.d, s.user.id, view.id), true);
  assert.equal((await s.remote.result(s.worker, 'boot-boot', job.taskId, 0, rated(3, 3, 3))).state, 'cancel');
  assert.equal(await s.cell(), undefined);
  const end = (await currentPindex(s.d, s.user.id))!.job!;
  assert.deepEqual([end.state, end.value], ['cancelled', null]);
});

test('refusals at the start: no worker, no comments, a locked column, another user', async () => {
  const noWorker = await setup(undefined, ['gateway']);
  await assert.rejects(noWorker.start(), /PINDEX_NO_WORKER/);
  assert.equal(noWorker.asked.length, 0, 'шлюз зря не спрашивается');
  assert.equal((await currentPindex(noWorker.d, noWorker.user.id))!.available, false);
  await assert.rejects((await setup([])).start(), /PINDEX_NO_COMMENTS/);

  const s = await setup();
  await s.d.lists.setCells(s.list.id, [{ rowId: s.rowId, columnId: TG, value: '@nick' }]);
  await assert.rejects(s.start(), /PINDEX_BAD_CELL/);
  const other = { id: (await s.d.users.upsertByTgId({ tgId: '2', displayName: 'o' })).id, tgId: '2' };
  await assert.rejects(startPindex(s.d, other, s.input), /NOT_FOUND/);
  const now = (await s.d.lists.head(s.list.id))!;
  await s.d.lists.saveColumns(s.list.id, now.version, COLUMNS.map((c) => (c.id === PI ? { ...c, locked: true } : c)));
  await assert.rejects(s.start(), /LIST_COLUMN_LOCKED/);
});

test('without a worker the site closes the task, so the next one can start', async () => {
  const s = await setup();
  const view = await s.start();
  const site = new Runner(s.d, [pindexOnSite], () => {});
  try {
    await site.tick();
    assert.equal((await s.d.tasks.get(view.id))!.state, 'queued', 'пока идёт фора воркеру, сайт его не трогает');
    // Воркер взял задание и вернул его при остановке.
    await s.claim();
    await s.d.tasks.release(`worker:${s.worker.id}:boot-boot`);
    await site.tick();
    for (let i = 0; i < 200 && (await s.d.tasks.get(view.id))!.state !== 'failed'; i++) await new Promise((r) => setTimeout(r, 5));
    const job = (await currentPindex(s.d, s.user.id))!.job!;
    assert.equal(job.state, 'failed');
    assert.match(job.error!, /воркер занят другим заданием или пропал/);
    assert.equal((await s.start()).state, 'queued');
    const again = (await currentPindex(s.d, s.user.id))!.job!;
    assert.equal(await cancelPindex(s.d, s.user.id, again.id), true);
    assert.equal((await currentPindex(s.d, s.user.id))!.job!.state, 'cancelled');
  } finally {
    await site.stop();
  }
});
