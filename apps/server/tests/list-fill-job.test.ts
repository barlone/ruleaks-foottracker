import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { funstatGapBig, listFillKey, newId, type ListColumn } from '@ft/shared';
import { GatewayError, type Deps } from '../src/ports.ts';

// Заливка списка по условию «Большая разница количества комментариев с FunStat»: порог, задание, остановка без ответа.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { FunstatError } = await import('../src/funstat/pool.ts');
const { HttpGateway } = await import('../src/adapters/http/gateway.ts');
const { FILL_RETRY, cancelListFill, currentListFill, listFillTask, startListFill } = await import('../src/search/listFill.ts');
const { Runner } = await import('../src/tasks/runner.ts');
FILL_RETRY.pausesMs = [1, 1];

const TG = newId();
const COLUMNS = [{ id: TG, title: '', type: 'tgids', locked: true }] as ListColumn[];
const id = (n: number) => String(100000 + n);
type Answer = number | Error | (() => number);

/** pairs — по строке на пару [у нас, в FunStat]; ID строки — id(номер). */
async function setup(cells: string[], ours: Record<string, Answer>, funstat: Record<string, Answer>) {
  const asked: string[] = [];
  const give = (a: Answer | undefined) => {
    if (a instanceof Error) throw a;
    return typeof a === 'function' ? a() : a ?? 0;
  };
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' },
    gateway: { tgCommentCount: async (_t: string, tgid: string) => (asked.push(tgid), give(ours[tgid])) },
    funstat: { available: async () => true, get: async (path: string) => ({ body: give(funstat[/users\/(\d+)\/messages_count$/.exec(path)![1]!]), tokenId: 'x' }) },
  } as unknown as Deps;
  const user = { id: (await d.users.upsertByTgId({ tgId: '1', displayName: 'u' })).id, tgId: '1' };
  const list = await d.lists.create({ ownerId: user.id, title: 'l', descriptionMd: '', columns: COLUMNS });
  await d.lists.addRows(list.id, cells.map((c) => ({ id: newId(), cells: { [TG]: c } })));
  const run = async (color = '#FF0000') => {
    await startListFill(d, user, { listId: list.id, columnId: TG, color, special: 'funstat-comments' });
    const site = new Runner(d, [listFillTask(d)], () => {});
    try {
      await site.tick();
      for (let i = 0; i < 400 && /queued|running/.test((await job()).state); i++) await new Promise((r) => setTimeout(r, 5));
    } finally {
      await site.stop();
    }
    return job();
  };
  const job = async () => (await currentListFill(d, user.id)).job!;
  const fills = async () => (await d.lists.get(list.id))!.rows.map((r) => r.cells[listFillKey(TG)] ?? '');
  return { d, user, list, run, job, fills, asked };
}

test('threshold depends on our count and works both ways', () => {
  const cases: [number, number, boolean][] = [
    [0, 5, false], [0, 6, true], [10, 15, false], [10, 16, true], [10, 4, true],
    [11, 31, false], [11, 32, true], [100, 121, true], [100, 80, false],
    [101, 151, false], [101, 152, true], [1000, 1051, true],
    [1001, 1101, false], [1001, 1102, true], [5000, 4899, true],
  ];
  for (const [a, b, big] of cases) assert.equal(funstatGapBig(a, b), big, `${a} / ${b}`);
});

test('fills only the rows with a big gap; a repeated ID is asked once; clearing works too', async () => {
  const s = await setup([id(1), id(2), id(1), '@nick', ''], { [id(1)]: 1, [id(2)]: 50 }, { [id(1)]: 14, [id(2)]: 60 });
  const job = await s.run();
  assert.deepEqual([job.state, job.total, job.done, job.matched, job.filled], ['done', 2, 2, 1, 2]);
  assert.deepEqual(await s.fills(), ['#ff0000', '', '#ff0000', '', '']);
  assert.deepEqual(s.asked, [id(1), id(2)]);
  assert.equal((await s.run('')).filled, 2);
  assert.deepEqual(await s.fills(), ['', '', '', '', '']);
});

test('no answer from the gateway or FunStat stops the task at that row; earlier fills stay', async () => {
  const cells = [id(1), id(2), id(3)];
  const ok = { [id(1)]: 0, [id(2)]: 0, [id(3)]: 0 };
  const far = { [id(1)]: 100, [id(2)]: 100, [id(3)]: 100 };
  const fs = await setup(cells, ok, { ...far, [id(2)]: new FunstatError('TIMEOUT') });
  let job = await fs.run();
  assert.deepEqual([job.state, job.done], ['failed', 1]);
  assert.equal(job.error, 'Заливка остановлена на строке 2: нет ответа от FunStat — время ожидания вышло');
  assert.deepEqual(await fs.fills(), ['#ff0000', '', '']);

  const gw = await setup(cells, { ...ok, [id(2)]: new GatewayError('База данных поиска недоступна, попробуйте позже', '4') }, far);
  job = await gw.run();
  assert.match(job.error!, /на строке 2: нет ответа от шлюза — База данных/);
  assert.equal(gw.asked.length, 4, 'один ID и три попытки другого');
  assert.deepEqual(await gw.fills(), ['#ff0000', '', '']);

  const hidden = await setup(cells, ok, { ...far, [id(1)]: new FunstatError('API', 403) });
  job = await hidden.run();
  assert.deepEqual([job.state, job.done, job.hidden, job.filled], ['done', 3, 1, 2], 'закрывший данные пропускается');
  assert.deepEqual(await hidden.fills(), ['', '#ff0000', '#ff0000']);

  let n = 0;
  const blink = await setup([id(1)], ok, { [id(1)]: () => { if (!n++) throw new FunstatError('NET'); return 9; } });
  assert.equal((await blink.run()).state, 'done', 'разовый обрыв связи — не остановка');
});

test('start is refused without tokens, IDs or rights; a queued task is cancelled', async () => {
  const s = await setup(['@nick'], {}, {});
  await assert.rejects(s.run(), /LIST_FILL_EMPTY/);
  const other = { id: (await s.d.users.upsertByTgId({ tgId: '2', displayName: 'o' })).id, tgId: '2' };
  const req = { listId: s.list.id, columnId: TG, color: '', special: 'funstat-comments' as const };
  await assert.rejects(startListFill(s.d, other, req), /NOT_FOUND/);
  await assert.rejects(startListFill({ ...s.d, funstat: { available: async () => false } } as unknown as Deps, s.user, req), /FUNSTAT_NO_TOKENS/);
  const q = await setup([id(1)], {}, {});
  const job = await startListFill(q.d, q.user, { ...req, listId: q.list.id });
  await assert.rejects(startListFill(q.d, q.user, { ...req, listId: q.list.id }), /LIST_FILL_BUSY/);
  assert.equal(await cancelListFill(q.d, q.user.id, job.id), true);
  assert.equal((await q.job()).state, 'cancelled');
});

test('gateway: the count is the sum over groups, anything else is an error', async (t) => {
  const { createServer } = await import('node:http');
  const answers: unknown[] = [{ groups: [{ label: 'a', name: 'A', count: 3 }, { label: '', name: 'B', count: 4 }] }, { groups: [] }, { ok: 1 }];
  const urls: string[] = [];
  const srv = createServer((req, res) => {
    if (req.url === '/limits') return void res.writeHead(404).end('{}');
    urls.push(req.url!);
    res.setHeader('Content-Type', 'application/json').end(JSON.stringify(answers.shift()));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const gw = new HttpGateway({ enabled: true, baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, token: '', timeoutMs: 2000, minIntervalMs: 1, pollIntervalMs: 1, jobTimeoutMs: 1000 });
  assert.equal(await gw.tgCommentCount('t', id(1)), 7);
  assert.equal(await gw.tgCommentCount('t', id(1)), 0);
  await assert.rejects(gw.tgCommentCount('t', id(1)), GatewayError);
  assert.equal(urls[0], `/tgcmnts/v1/comments.summary?tgid=${id(1)}`);
});
