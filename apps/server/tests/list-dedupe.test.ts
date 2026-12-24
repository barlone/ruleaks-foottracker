import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { LIST_MAX_CELL, ListDedupe, dedupeListRows, newId, type ListColumn, type ListMergeAction, type ListRow } from '@ft/shared';

// Операция «Дедупликация» над списком.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { listsRouter } = await import('../src/routers/lists.ts');

const col = (type: string): ListColumn => ({ id: newId(), title: '', type });
const [PHONE, NAME, NOTE, TAGS, FLAG, BDAY] = [col('phones'), col('names'), col('text'), col('textlist'), col('flag'), col('bdays')];
const columns = [PHONE, NAME, NOTE, TAGS, FLAG, BDAY];
const row = (phone: string, name = '', note = '', tags = '', flag = '', bday = ''): ListRow => ({
  id: newId(),
  cells: Object.fromEntries(([[PHONE, phone], [NAME, name], [NOTE, note], [TAGS, tags], [FLAG, flag], [BDAY, bday]] as const).filter(([, v]) => v).map(([c, v]) => [c.id, v])),
});
const op = (columnId: string, others: Record<string, ListMergeAction> = {}) => ListDedupe.parse({ columnId, others });

test('phones in any notation are one value, the first row stays in place, empty values are not duplicates', () => {
  const rows = [row(''), row('+7 (999) 000-00-01'), row('79990000002', 'Б'), row('89990000001', 'А'), row('')];
  const r = dedupeListRows(rows, columns, op(PHONE.id));
  assert.deepEqual(r.rows.map((x) => x.id), [rows[0]!.id, rows[1]!.id, rows[2]!.id, rows[4]!.id]);
  assert.deepEqual(r.removed, [rows[3]!.id]);
  assert.equal(r.groups, 1);
  // Первое непустое значение, а не пустая ячейка первой строки.
  assert.equal(r.rows[1]!.cells[NAME.id], 'А');
  assert.equal(r.rows[1]!.cells[PHONE.id], '+7 (999) 000-00-01');
});

test('join keeps different values once, with a symbol, a line break or as list items', () => {
  const rows = [row('79990000001', 'Иван', 'x', 'а; б'), row('79990000001', 'ИВАН', 'y', 'б; в', '1'), row('79990000001', 'Пётр')];
  const r = dedupeListRows(rows, columns, op(PHONE.id, {
    [NAME.id]: { do: 'join', sep: '\n' }, [NOTE.id]: { do: 'join', sep: ' | ' }, [TAGS.id]: { do: 'join', sep: '#' }, [FLAG.id]: { do: 'join', sep: ';' },
  }));
  assert.equal(r.rows.length, 1);
  const cells = r.rows[0]!.cells;
  assert.deepEqual([cells[NAME.id], cells[NOTE.id], cells[TAGS.id], cells[FLAG.id]], ['Иван\nПётр', 'x | y', 'а; б; в', '1']);
});

test('dates compare in any notation, a flag column is never deduplicated', () => {
  const rows = [row('1', '', '', '', '1', '01.02.1980'), row('2', '', '', '', '1', '1980-02-01')];
  assert.equal(dedupeListRows(rows, columns, op(BDAY.id)).rows.length, 1);
  assert.equal(dedupeListRows(rows, columns, op(FLAG.id)).rows.length, 2);
});

test('values that do not fit into a cell are dropped whole and counted', () => {
  const long = 'я'.repeat(LIST_MAX_CELL - 5);
  const r = dedupeListRows([row('1', '', long), row('1', '', 'слишком длинно'), row('1', '', 'ок')], columns, op(PHONE.id, { [NOTE.id]: { do: 'join', sep: ', ' } }));
  assert.equal(r.cut, 1);
  assert.equal(r.rows[0]!.cells[NOTE.id], `${long}, ок`);
});

test('100 000 rows are handled quickly', () => {
  const rows = Array.from({ length: 100_000 }, (_, i) => row(String(79990000000 + (i % 30_000)), `Имя ${i}`));
  const from = performance.now();
  assert.equal(dedupeListRows(rows, columns, op(PHONE.id, { [NAME.id]: { do: 'join', sep: '; ' } })).rows.length, 30_000);
  const ms = performance.now() - from;
  assert.ok(ms < 5000, `${ms} ms`);
});

test('the procedure needs edit rights and the current structure, and writes the result', async (t) => {
  const d = { ...memoryStore(null), soloUserId: null, bot: { getAccess: async () => ({ active: true }) } } as any;
  t.after(() => d.authGuard.close?.());
  const user = async (tgId: string) => ({ ...(await d.users.upsertByTgId({ tgId, username: null, displayName: tgId })), settings: {}, access: { active: true } });
  const [owner, stranger] = [await user('9201'), await user('9202')];
  const caller = (u: unknown) => listsRouter.createCaller({ deps: d, user: u, session: null, req: { log: { info() {}, warn() {}, error() {} } }, res: {} } as any);
  const l = await d.lists.create({ ownerId: owner.id, title: 'l', descriptionMd: '', columns });
  await d.lists.addRows(l.id, [row('79990000001', 'А'), row('89990000001', 'Б')]);
  const input = { id: l.id, version: l.version, op: op(PHONE.id, { [NAME.id]: { do: 'join', sep: '\n' } }) };
  await assert.rejects(caller(stranger).dedupe(input), /NOT_FOUND/);
  await assert.rejects(caller(owner).dedupe({ ...input, version: l.version + 1 }), /VERSION_CONFLICT/);
  await assert.rejects(caller(owner).dedupe({ ...input, op: op(FLAG.id) }), /BAD_COLUMN/);
  assert.equal((await caller(owner).dedupe(input)).removed, 1);
  const after = await d.lists.get(l.id);
  assert.equal(after.rows.length, 1);
  assert.equal(after.rows[0].cells[NAME.id], 'А\nБ');
  assert.equal(after.version, l.version);
});
