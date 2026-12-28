import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  applyListCells, dedupeListRows, fillListEdits, listFillSpecial, listCellFill, listCellInvalid, listFillInk, listFillKey, newId, normalizeListCell, rowsForColumns, sortListRows,
  type DataList, type ListColumn, type ListRow,
} from '@ft/shared';
import type { Deps } from '../src/ports.ts';

// Заливка ячеек цветом и колонка PIndex.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { listsRouter } = await import('../src/routers/lists.ts');
const { listXlsx } = await import('../src/xlsx/listBook.ts');
const { listPdf } = await import('../src/pdf/listReport.ts');

const col = (id: string, type: string, p: Partial<ListColumn> = {}): ListColumn => ({ id, title: id, type, ...p });
const row = (id: string, cells: Record<string, string>): ListRow => ({ id, cells });
const F = listFillKey;

test('PIndex values: a signed whole number or nothing, colour follows the range', () => {
  for (const [text, value] of [['2', '2'], ['+3', '3'], ['−1', '-1'], [' -2 ', '-2'], ['-0', '0'], ['5', '5'], ['−1250', '-1250'], ['+007', '7'], ['текст', ''], ['1.5', ''], ['1234567890', ''], ['', '']] as const) {
    assert.equal(normalizeListCell('pindex', text), value, text);
    assert.equal(listCellInvalid('pindex', text), !!text.trim() && !value, text);
  }
  const p = col('p', 'pindex');
  const colors: [string, string[]][] = [
    ['#ff0000', ['-100000', '-500']], ['#c00000', ['-499', '-100']], ['#f4b6b6', ['-99', '-1']], ['#a9bccf', ['0']],
    ['#c0dcc0', ['1', '99']], ['#008000', ['100', '499']], ['#00ff00', ['500', '100000']],
  ];
  for (const [color, values] of colors) for (const v of values) assert.equal(listCellFill(row('r', { p: v }), p), color, v);
  assert.equal(listCellFill(row('r', {}), p), undefined);
  assert.equal(listFillInk('#008000'), '#ffffff');
  assert.equal(listFillInk('#00ff00'), '#000000');
});

test('manual fill lives next to the value; PIndex, colour marks and unknown columns take none', () => {
  const columns = [col('a', 'text'), col('p', 'pindex'), col('m', 'color')];
  const r = applyListCells(row('r', { a: 'x' }), [
    { columnId: F('a'), value: '#FF0000' }, { columnId: F('p'), value: '#ff0000' }, { columnId: F('m'), value: '#ff0000' }, { columnId: F('z'), value: '#ff0000' },
  ], columns);
  assert.deepEqual(r.cells, { a: 'x', [F('a')]: '#ff0000' });
  const noValue = applyListCells(r, [{ columnId: 'a', value: '' }], columns);
  assert.deepEqual(noValue.cells, { [F('a')]: '#ff0000' });
  assert.deepEqual(applyListCells(noValue, [{ columnId: F('a'), value: '' }], columns).cells, {});
});

test('structure change: fills go with their column, text becoming PIndex keeps what fits', () => {
  const before = [col('a', 'text'), col('b', 'text')];
  const rows = [row('1', { a: '+250', b: 'x', [F('a')]: '#ff0000', [F('b')]: '#00ff00' }), row('2', { a: 'много', b: 'y' })];
  assert.deepEqual(rowsForColumns(rows, before, [col('a', 'inns'), col('b', 'text')]), rows);
  assert.deepEqual(rowsForColumns(rows, before, [col('a', 'pindex'), col('b', 'text')]).map((r) => r.cells), [{ a: '250', b: 'x', [F('b')]: '#00ff00' }, { b: 'y' }]);
  assert.deepEqual(rowsForColumns(rows, before, [col('b', 'text')]).map((r) => r.cells), [{ b: 'x', [F('b')]: '#00ff00' }, { b: 'y' }]);
});

test('fill by condition: only cells whose colour changes are edited', () => {
  const rows = [row('a', { k: 'x', [F('k')]: '#ffff00' }), row('b', { k: 'y' }), row('c', { [F('k')]: '#ff0000' })];
  const edit = (rowId: string, value: string) => ({ rowId, columnId: F('k'), value });
  assert.deepEqual(fillListEdits(rows, 'k', '#ffff00'), [edit('b', '#ffff00'), edit('c', '#ffff00')]);
  assert.deepEqual(fillListEdits(rows, 'k', ''), [edit('a', ''), edit('c', '')]);
  assert.equal(listFillSpecial('tgids').length, 1);
  assert.deepEqual([listFillSpecial('phones'), listFillSpecial('constructor')], [[], []]);
});

test('sort and dedupe', () => {
  const columns = [col('k', 'text'), col('p', 'pindex')];
  const rows = [row('a', { p: '1' }), row('b', { p: '-3' }), row('c', {}), row('d', { p: '-1' }), row('e', { p: '0' })];
  assert.deepEqual(sortListRows(rows, columns, { keys: [{ columnId: 'p', desc: false }] }), ['b', 'd', 'e', 'a', 'c']);
  assert.deepEqual(sortListRows(rows, columns, { keys: [{ columnId: 'p', desc: true }] }), ['a', 'e', 'd', 'b', 'c']);
  const wide = ['-1000', '20', '-3', '1000', '3', '-20'].map((p) => row(p, { p }));
  assert.deepEqual(sortListRows(wide, columns, { keys: [{ columnId: 'p', desc: false }] }), ['-1000', '-20', '-3', '3', '20', '1000']);
  const r = dedupeListRows([row('1', { k: 'x' }), row('2', { k: 'x', p: '-2', [F('k')]: '#ffff00' }), row('3', { k: 'x', p: '2' })], columns, { columnId: 'k', others: { p: { do: 'join', sep: ', ' } } });
  assert.deepEqual(r.rows.map((x) => x.cells), [{ k: 'x', p: '-2', [F('k')]: '#ffff00' }]);
});

test('server: fill is stored, allowed in a locked column; Excel and PDF are built', async (t) => {
  const d = { ...memoryStore(null), soloUserId: null, notifier: null } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  const { id: userId } = await d.users.upsertByTgId({ tgId: '9401', username: null, displayName: 'u' });
  const api = listsRouter.createCaller({ deps: d, user: { id: userId, tgId: '9401', settings: {}, access: { active: true } }, sessionId: 's', ip: 'test' } as never);
  const [A, P, R] = [newId(), newId(), newId()];
  const l = await d.lists.create({ ownerId: userId, title: 'l', descriptionMd: '', columns: [col(A, 'text', { locked: true }), col(P, 'pindex')] });
  await api.addRows({ id: l.id, rows: [{ id: R, cells: { [P]: '-2', [F(A)]: '#008000' } }] });
  await api.setCells({ id: l.id, cells: [{ rowId: R, columnId: F(A), value: '#00ff00' }, { rowId: R, columnId: P, value: '+3' }] });
  await assert.rejects(api.setCells({ id: l.id, cells: [{ rowId: R, columnId: A, value: 'x' }] }), /LIST_COLUMN_LOCKED/);
  const list = (await d.lists.get(l.id)) as DataList;
  assert.deepEqual(list.rows[0]!.cells, { [P]: '3', [F(A)]: '#00ff00' });
  const book = await listXlsx(list, { timeZone: 'UTC' });
  assert.ok(book.data.length > 1000);
  const pdf = await listPdf(d, list, { timeZone: 'UTC' } as never);
  assert.ok(pdf);
});
