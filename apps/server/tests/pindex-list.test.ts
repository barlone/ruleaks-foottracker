import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { newId, pindexListPlan, type ListColumn } from '@ft/shared';
import type { Deps, WorkerRecord } from '../src/ports.ts';

// Операция «Расчёт PIndex» над списком: отбор строк, шаги воркера, сбои, ожидание воркера.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
process.env.FT_CONFIG_WORKERS = 'true';
const { memoryStore } = await import('../src/deps.ts');
const { PINDEX_BATCH } = await import('../src/search/pindex.ts');
const { cancelPindexList, currentPindexList, dismissPindexList, pindexListOnSite, pindexListSteps, startPindexList } = await import('../src/search/pindexList.ts');
const { RemoteTasks } = await import('../src/tasks/remote.ts');
const { Runner } = await import('../src/tasks/runner.ts');

const [TG, PI] = [newId(), newId()];
const COLUMNS = [{ id: TG, title: '', type: 'tgids' }, { id: PI, title: '', type: 'pindex' }] as ListColumn[];
const [A, B, C] = ['1143789744', '555555555', '777777777'];
const BOOT = 'boot-boot';
const comments = (n: number) => Array.from({ length: n }, () => ({ msg_id: 1, r2msg_id: 0, grp_id: 1, usr_id: 1, dt: '', url: '', r2text: '', text: 'текст' }));

/** cells — строки: [Telegram ID, PIndex]; answers — комментарии по ID (число) или сбой шлюза. */
async function setup(cells: [string, string?][], answers: Record<string, number | Error | Promise<number>>, capabilities = ['pindex']) {
  const asked: string[] = [];
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' },
    gateway: { start: async (_t: string, _p: string, { tgid }: { tgid: string }) => {
      asked.push(tgid);
      const a = await answers[tgid];
      if (a instanceof Error) throw a;
      return { state: 'done', jobId: '1', result: { job: { groups: [], comments: comments(a ?? 0) } } };
    } },
  } as unknown as Deps;
  const user = { id: (await d.users.upsertByTgId({ tgId: '1', displayName: 'u' })).id, tgId: '1' };
  const list = await d.lists.create({ ownerId: user.id, title: 'l', descriptionMd: '', columns: COLUMNS });
  const rows = cells.map(([tg, pi]) => ({ id: newId(), cells: { [TG]: tg, ...(pi ? { [PI]: pi } : {}) } }));
  await d.lists.addRows(list.id, rows);
  const worker = await d.workers.create({ id: newId(), ownerId: user.id, name: 'w', secretHash: 'x', createdBy: user.id }) as WorkerRecord;
  await d.workers.seen(worker.id, { capabilities, slots: 1, version: '1', platform: 't' });
  worker.capabilities = capabilities;
  const remote = () => new RemoteTasks(d, [pindexListSteps(d)], () => {});
  const values = async () => (await d.lists.get(list.id))!.rows.map((r) => r.cells[PI] ?? '');
  const job = async () => (await currentPindexList(d, user.id))!.job!;
  const start = (recalc = false) => startPindexList(d, user, { listId: list.id, tgColumnId: TG, columnId: PI, recalc });
  return { d, user, list, rows, worker, remote, values, job, start, asked };
}

const rate = (texts: string[], cls: number) => ({ outcomes: texts.map(() => ({ ok: true, class: cls })) });

/** Воркер: исполняет задание до конца; answer — ответ на шаг с текстами. */
async function work(s: Awaited<ReturnType<typeof setup>>, answer = (texts: string[], _n: number): unknown => rate(texts, 1)) {
  const remote = s.remote();
  const [job] = await remote.claim(s.worker, BOOT, 1, () => false);
  assert.deepEqual(job!.context, {});
  let unit = job!.unit;
  let n = 0;
  const seqs = [unit.seq];
  for (;;) {
    const { texts } = unit.work as { texts: string[] };
    const reply = await remote.result(s.worker, BOOT, job!.taskId, unit.seq, texts.length ? answer(texts, n++) : { outcomes: [] });
    if (reply.state !== 'continue') return { state: reply.state, seqs };
    unit = reply.unit!;
    seqs.push(unit.seq);
  }
}

test('plan: a repeated ID is one calculation, filled rows are skipped unless asked to recalculate', () => {
  const row = (tg: string, pi = '') => ({ id: newId(), cells: { [TG]: tg, [PI]: pi } });
  const rows = [row(A), row(B, '5'), row(A), row('@nick'), row(''), row('-100123456789'), row(A, '3')];
  const plan = (recalc: boolean) => pindexListPlan(rows, { tgColumnId: TG, columnId: PI, recalc });
  const first = plan(false);
  assert.deepEqual(first.items, [{ tgid: A, rowIds: [rows[0]!.id, rows[2]!.id] }]);
  assert.deepEqual([first.rows, first.filled, first.noId], [2, 2, 3]);
  const all = plan(true);
  assert.deepEqual([all.items.length, all.rows, all.filled, all.noId], [2, 4, 0, 3]);
});

test('the whole list: sums go to every row with the ID, a user without comments is left empty', async () => {
  const s = await setup([[A], [B], [A], [C, '9'], ['@nick']], { [A]: PINDEX_BATCH + 2, [B]: 0, [C]: 3 });
  assert.equal((await s.start()).total, 2);
  await assert.rejects(s.start(), /PINDEX_BUSY/);
  const { state, seqs } = await work(s);
  assert.equal(state, 'done');
  assert.deepEqual(seqs, seqs.map((_, i) => i), 'номера шагов — подряд');
  assert.deepEqual(await s.values(), ['12', '', '12', '9', '']);
  assert.deepEqual(s.asked, [A, B], 'повторный ID и готовая строка у шлюза не спрашиваются');
  const job = await s.job();
  assert.deepEqual([job.state, job.done, job.written, job.empty, job.errors, job.current], ['done', 2, 2, 1, 0, null]);
  assert.equal(await dismissPindexList(s.d, s.user.id, job.id), true);
  await assert.rejects((await setup([[A, '1']], {})).start(), /PINDEX_LIST_EMPTY/);
});

test('recalculate overwrites saved values', async () => {
  const s = await setup([[A, '100'], [B, '7']], { [A]: 2, [B]: 0 });
  await s.start(true);
  await work(s, (t) => rate(t, -3));
  assert.deepEqual(await s.values(), ['-6', '7'], 'без комментариев прежнее значение остаётся');
});

test('a failure on one user does not stop the list; five in a row do', async () => {
  const s = await setup([[A], [B]], { [A]: 2, [B]: 2 });
  await s.start();
  await work(s, (t, n) => (n ? rate(t, 1) : { outcomes: [{ ok: true, class: 3 }, { ok: false, error: 'Сервис PIndex не ответил вовремя' }] }));
  assert.deepEqual(await s.values(), ['', '2'], 'неполная сумма не пишется');
  const job = await s.job();
  assert.deepEqual([job.state, job.errors, job.lastError], ['done', 1, 'Сервис PIndex не ответил вовремя']);

  const ids = Array.from({ length: 7 }, (_, i) => String(100000 + i));
  const down = await setup(ids.map((x) => [x]), Object.fromEntries(ids.map((x) => [x, 1])));
  await down.start();
  await work(down, () => ({ outcomes: [{ ok: false, error: 'Сервис PIndex вернул HTTP 500' }] }));
  const end = await down.job();
  assert.deepEqual([end.state, end.done, end.errors], ['failed', 5, 5]);
  assert.match(end.error!, /остановлен: Сервис PIndex вернул HTTP 500/);
});

test('slow comments: the worker gets empty steps; the late texts do not mix with the answer to an empty one', async () => {
  let give!: (n: number) => void;
  const s = await setup([[A]], { [A]: new Promise<number>((r) => { give = r; }) });
  await s.start();
  const remote = s.remote();
  const [job] = await remote.claim(s.worker, BOOT, 1, () => false);
  assert.deepEqual(job!.unit, { seq: 0, work: { texts: [], maxFails: 1 } });
  give(2);
  await new Promise((r) => setTimeout(r, 10));
  const next = await remote.result(s.worker, BOOT, job!.taskId, 0, { outcomes: [] });
  assert.ok(next.state === 'continue' && next.unit);
  assert.equal(next.unit.seq, 1);
  assert.equal((next.unit.work as { texts: string[] }).texts.length, 2);
  // Сайт перезапустился: пользователь считается сначала, присланный результат за итог не принимается.
  const fresh = s.remote();
  const again = await fresh.result(s.worker, BOOT, job!.taskId, 1, rate(['', ''], 3));
  assert.ok(again.state === 'continue' && again.unit);
  assert.deepEqual([again.unit.seq, (again.unit.work as { texts: string[] }).texts.length], [2, 2]);
  assert.deepEqual(await s.values(), ['']);
  assert.equal((await fresh.result(s.worker, BOOT, job!.taskId, 2, rate(['', ''], -1))).state, 'done');
  assert.deepEqual(await s.values(), ['-2']);
});

test('rows edited during the calculation are left alone; cancel and a locked column stop it', async () => {
  const run = async (between: (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, recalc = false) => {
    const s = await setup([[A], [B]], { [A]: 1, [B]: 1 });
    await s.start(recalc);
    let once = true;
    const remote = s.remote();
    const [job] = await remote.claim(s.worker, BOOT, 1, () => false);
    let unit = job!.unit;
    for (;;) {
      const { texts } = unit.work as { texts: string[] };
      if (texts.length && once) {
        once = false;
        await between(s);
      }
      const r = await remote.result(s.worker, BOOT, job!.taskId, unit.seq, rate(texts, 2));
      if (r.state !== 'continue') return { s, state: r.state };
      unit = r.unit!;
    }
  };
  const filled = await run((s) => s.d.lists.setCells(s.list.id, [{ rowId: s.rows[0]!.id, columnId: PI, value: '50' }]));
  assert.deepEqual(await filled.s.values(), ['50', '2'], 'введённое вручную не затирается');
  assert.equal((await filled.s.job()).skipped, 1);
  const moved = await run((s) => s.d.lists.setCells(s.list.id, [{ rowId: s.rows[0]!.id, columnId: TG, value: C }]), true);
  assert.deepEqual(await moved.s.values(), ['', '2'], 'чужой PIndex к новому ID не попал');

  const cancelled = await run(async (s) => cancelPindexList(s.d, s.user.id, (await s.job()).id));
  assert.equal(cancelled.state, 'cancel');
  assert.deepEqual(await cancelled.s.values(), ['', '']);
  assert.equal((await cancelled.s.job()).state, 'cancelled');

  const locked = await run(async (s) => s.d.lists.saveColumns(s.list.id, (await s.d.lists.head(s.list.id))!.version, COLUMNS.map((c) => (c.id === PI ? { ...c, locked: true } : c))));
  assert.match((await locked.s.job()).error!, /Колонки списка изменили/);
});

test('without a worker the task waits in the queue and can be cancelled', async () => {
  await assert.rejects((await setup([[A]], {}, ['gateway'])).start(), /PINDEX_NO_WORKER/);
  const s = await setup([[A]], { [A]: 1 });
  const { id } = await s.start();
  await s.remote().claim(s.worker, BOOT, 1, () => false);
  await s.d.tasks.release(`worker:${s.worker.id}:${BOOT}`);
  const site = new Runner(s.d, [pindexListOnSite], () => {});
  try {
    await site.tick();
    for (let i = 0; i < 100 && (await s.job()).state !== 'queued'; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal((await s.job()).state, 'queued');
    await site.tick();
    assert.equal((await s.job()).state, 'queued', 'сайт не берёт его снова сразу');
    assert.equal((await work(s)).state, 'done');
    assert.deepEqual(await s.values(), ['1']);
    await s.start(true);
    assert.equal(await cancelPindexList(s.d, s.user.id, (await s.job()).id), true);
    assert.equal((await s.job()).state, 'cancelled');
    assert.notEqual((await s.job()).id, id);
  } finally {
    await site.stop();
  }
});
