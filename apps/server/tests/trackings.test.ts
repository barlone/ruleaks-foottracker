import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { TgTracking, TgTrackingChange } from '@ft/shared';
import type { BotNotification, Deps } from '../src/ports.ts';
import { MemoryUsers } from '../src/adapters/memory/store.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { checkTrackings } = await import('../src/trackings/changes.ts');
const { pageChecked, watchRound } = await import('../src/trackings/watch.ts');

/** Один пользователь и шлюз, чьи ответы задаёт тест. */
async function setup() {
  const users = new MemoryUsers();
  const { id } = await users.upsertByTgId({ tgId: '777', displayName: 'x' });
  const gw = {
    changes: [] as TgTrackingChange[],
    list: [{ tgid: '1', commentsAt: 'p0', likesAt: 'p0' }, { tgid: '2', commentsAt: 'p0', likesAt: 'p0' }]
      .map((x): TgTracking => ({ ...x, createdAt: '', frozen: false, notifyAlias: null })),
    fail: null as Error | null,
  };
  const sent: BotNotification[] = [];
  const deps = {
    users: Object.assign(users, { withToken: async () => [{ id, tgId: '777' }] }),
    bot: { getApiToken: async () => 'token' },
    gateway: {
      trackingChanges: async () => { if (gw.fail) throw gw.fail; const r = gw.changes; gw.changes = r.map((c) => ({ ...c, attrs: null })).filter((c) => c.comments || c.likes); return r; },
      trackings: async () => gw.list,
    },
    notifier: { notify: async (_id: string, m: BotNotification) => { sent.push(m); } },
  } as unknown as Deps;
  const round = async () => { const n = sent.length; await watchRound(deps, 'https://site.test', () => {}); return sent.length - n; };
  return { id, gw, sent, deps, round, users };
}
const ch = (tgid: string, comments: string | null, likes: string | null = null, attrs: string | null = null): TgTrackingChange => ({ tgid, comments, likes, attrs });

test('trackings watch: one message until the data is viewed, then a new one', async () => {
  const { gw, sent, round, users, id } = await setup();
  assert.equal(await round(), 0);
  gw.changes = [ch('1', 't1')];
  assert.equal(await round(), 1);
  assert.equal(sent[0]!.button!.url, 'https://site.test/trackings');
  assert.equal(await round(), 0, 'то же изменение');
  gw.changes = [ch('1', 't2')];
  assert.equal(await round(), 0, 'новые комментарии поверх непросмотренных');
  gw.list[0]!.commentsAt = 'p1';
  gw.changes = [ch('1', 't3')];
  assert.equal(await round(), 1, 'просмотрено между проверками, появилось новое');
  gw.changes = [ch('1', 't3'), ch('2', null, 't4')];
  assert.equal(await round(), 1, 'другой пользователь');
  assert.match(sent.at(-1)!.text, /с изменениями: 1\n• новые реакции: 1$/);
  gw.changes = [];
  assert.equal(await round(), 0);
  assert.deepEqual((await users.get(id))!.settings.trackedKnown, {}, 'просмотренное не копится');
});

test('trackings watch: attribute change is kept for the page and told once; frozen is silent', async () => {
  const { gw, deps, round, id } = await setup();
  gw.changes = [ch('1', null, null, 'a1')];
  assert.equal(await round(), 1);
  assert.equal(await round(), 0);
  assert.deepEqual(await checkTrackings(deps, id, 'token'), [ch('1', null, null, 'a1')]);
  gw.list[1]!.frozen = true;
  gw.changes = [ch('2', 't1')];
  assert.equal(await round(), 0);
});

test('trackings watch: failed message is retried; what the page showed is not repeated; open page is skipped', async () => {
  const { gw, deps, round, id } = await setup();
  const notify = deps.notifier!.notify;
  gw.changes = [ch('1', 't1', null, 'a1')];
  deps.notifier!.notify = async () => { throw new Error('queue'); };
  assert.equal(await round(), 0);
  deps.notifier!.notify = notify;
  assert.equal(await round(), 1);
  gw.changes = [ch('1', 't1'), ch('2', 't5')];
  await checkTrackings(deps, id, 'token');
  assert.equal(await round(), 0, 'показано страницей');
  gw.changes = [ch('2', 't5', 't6')];
  pageChecked(id);
  assert.equal(await round(), 0, 'раздел открыт');
  const now = Date.now;
  Date.now = () => now() + 200_000;
  try { assert.equal(await round(), 1, 'раздел закрыт'); } finally { Date.now = now; }
});
