import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { ListSort, newId, sortListRows, type ListColumn } from '@ft/shared';

// Операция «Сортировка» над списком.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { listsRouter } = await import('../src/routers/lists.ts');

/** Список из одной колонки → значения в новом порядке. */
function sorted(type: string, values: string[], desc = false): string[] {
  const c: ListColumn = { id: newId(), title: '', type };
  const rows = values.map((v) => ({ id: newId(), cells: v ? { [c.id]: v } : {} as Record<string, string> }));
  const by = new Map(rows.map((r) => [r.id, r.cells[c.id] ?? '']));
  return sortListRows(rows, [c], { keys: [{ columnId: c.id, desc }] }).map((id) => by.get(id)!);
}

test('text ignores case, numbers inside compare as numbers, empty values are last either way', () => {
  assert.deepEqual(sorted('text', ['дом 10', '', 'Дом 2', 'Ёлка', 'жук', 'енот']), ['Дом 2', 'дом 10', 'Ёлка', 'енот', 'жук', '']);
  assert.deepEqual(sorted('text', ['а', '', 'в', 'б'], true), ['в', 'б', 'а', '']);
});

test('dates go by calendar in any notation, unreadable ones after them', () => {
  assert.deepEqual(sorted('bdays', ['02.01.1990', 'неизвестно', '1985-12-31', '', '01.02.1980']), ['01.02.1980', '1985-12-31', '02.01.1990', 'неизвестно', '']);
});

test('phones compare without separators, a cleared flag is a value too', () => {
  assert.deepEqual(sorted('phones', ['+7 (999) 000-00-03', '89990000001', '79990000002']), ['89990000001', '79990000002', '+7 (999) 000-00-03']);
  assert.deepEqual(sorted('flag', ['', '1', '']), ['', '', '1']);
  assert.deepEqual(sorted('flag', ['', '1', ''], true), ['1', '', '']);
});

test('the next column decides between equal ones, fully equal rows keep their order', () => {
  const [A, B] = [{ id: newId(), title: '', type: 'text' }, { id: newId(), title: '', type: 'text' }];
  const row = (id: string, a: string, b: string) => ({ id, cells: { [A.id]: a, [B.id]: b } });
  const rows = [row('1', 'б', '1'), row('2', 'А', '1'), row('3', 'а', '2'), row('4', 'а', '1')];
  assert.deepEqual(sortListRows(rows, [A, B], { keys: [{ columnId: A.id, desc: false }, { columnId: B.id, desc: true }] }), ['3', '2', '4', '1']);
  assert.ok(!ListSort.safeParse({ keys: [{ columnId: A.id, desc: false }, { columnId: A.id, desc: true }] }).success);
});

test('100 000 different values are sorted quickly', () => {
  const values = Array.from({ length: 100_000 }, (_, i) => `Имя ${(i * 7919) % 100_000}`);
  const from = performance.now();
  assert.equal(sorted('names', values)[99_999], 'Имя 99999');
  const ms = performance.now() - from;
  console.log(`${Math.round(ms)} ms`);
  assert.ok(ms < 10_000, `${ms} ms`);
});

test('the procedure needs edit rights and known columns, and saves the order', async (t) => {
  const d = { ...memoryStore(null), soloUserId: null, bot: { getAccess: async () => ({ active: true }) } } as any;
  t.after(() => d.authGuard.close?.());
  const user = async (tgId: string) => ({ ...(await d.users.upsertByTgId({ tgId, username: null, displayName: tgId })), settings: {}, access: { active: true } });
  const [owner, stranger] = [await user('9301'), await user('9302')];
  const caller = (u: unknown) => listsRouter.createCaller({ deps: d, user: u, session: null, req: { log: { info() {}, warn() {}, error() {} } }, res: {} } as any);
  const c = { id: newId(), title: '', type: 'text' };
  const l = await d.lists.create({ ownerId: owner.id, title: 'l', descriptionMd: '', columns: [c] });
  await d.lists.addRows(l.id, ['в', 'а', 'б'].map((v) => ({ id: newId(), cells: { [c.id]: v } })));
  const input = { id: l.id, version: l.version, op: { keys: [{ columnId: c.id, desc: false }] } };
  await assert.rejects(caller(stranger).sort(input), /NOT_FOUND/);
  await assert.rejects(caller(owner).sort({ ...input, version: l.version + 1 }), /VERSION_CONFLICT/);
  await assert.rejects(caller(owner).sort({ ...input, op: { keys: [{ columnId: newId(), desc: false }] } }), /BAD_COLUMN/);
  assert.equal((await caller(owner).sort(input)).version, l.version);
  assert.deepEqual((await d.lists.get(l.id)).rows.map((r: any) => r.cells[c.id]), ['а', 'б', 'в']);
});
