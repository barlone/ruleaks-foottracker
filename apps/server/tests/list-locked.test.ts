import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  ListSearchRequest, bestLeakRow, dedupeListRows, fillListCells, listCellQuery, listCellTgUser, listMarkColumns, listResultColumns, newId,
  type LeakCard, type LeakTuple, type ListColumn, type ListResultColumn,
} from '@ft/shared';
import type { Deps } from '../src/ports.ts';

// «Неизменяемая» колонка списка и «Поиск списком» с записью в сам исходный список.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { listsRouter } = await import('../src/routers/lists.ts');
const { listSearchSteps, startListSearch } = await import('../src/search/listSearch.ts');

const [TG, PHONE, MAILS, NAME, FLAG] = [newId(), newId(), newId(), newId(), newId()];
const COLUMNS: ListColumn[] = [
  { id: TG, title: '', type: 'tgids', locked: true }, { id: PHONE, title: '', type: 'phones' }, { id: MAILS, title: 'Email-ы', type: 'textlist' },
  { id: NAME, title: '', type: 'names' }, { id: FLAG, title: '', type: 'flag' },
];
const leaks = (...tuples: Partial<LeakTuple>[]): LeakCard[] => [{ leak: 'l', tuples: tuples.map((x, i) => ({ tuple: i, ...x })) }];
const answer = (...cards: LeakCard[][]) => ({ outcomes: cards.map((c) => ({ ok: true, body: { job: { state: 'done', leaks: c } } })) });

async function setup(t: TestContext) {
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' }, gateway: {},
  } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  const { id } = await d.users.upsertByTgId({ tgId: '9301', username: null, displayName: 'u' });
  const user = { id, tgId: '9301' };
  const l = await d.lists.create({ ownerId: user.id, title: 'l', descriptionMd: '' });
  const list = await d.lists.saveColumns(l.id, l.version, COLUMNS);
  const rows = [
    { id: newId(), cells: { [TG]: '1001' } },
    { id: newId(), cells: { [TG]: '1002', [PHONE]: '+79990000000', [MAILS]: 'a@x.example' } },
    { id: newId(), cells: { [TG]: '1003' } },
  ];
  await d.lists.addRows(list.id, rows);
  const req = (p: object = {}) => ListSearchRequest.parse({
    sourceId: list.id, targetId: list.id, variants: [`tgid:${TG}`], filter: { start: null, count: null, cond: null }, targetMode: null,
    columns: [TG, PHONE, MAILS], mapping: { [MAILS]: 'emails' }, ...p,
  });
  const open = async () => {
    const task = (await d.tasks.claim('r', ['list-search'], 1, 60_000, { ownerId: user.id }))[0]!;
    return { task, run: await listSearchSteps(d).open(task) };
  };
  const cells = async () => (await d.lists.get(list.id))!.rows.map((r) => r.cells);
  const api = listsRouter.createCaller({ deps: d, user: { ...user, settings: {}, access: { active: true } }, sessionId: 's', ip: 'test' } as never);
  return { d, user, list, rows, req, open, cells, api };
}

test('locked column: no edits and no new values, rows can be deleted, other columns are editable', async (t) => {
  const { d, list, rows, cells, api } = await setup(t);
  await assert.rejects(api.setCells({ id: list.id, cells: [{ rowId: rows[0]!.id, columnId: TG, value: '5' }] }), /LIST_COLUMN_LOCKED/);
  await assert.rejects(api.setCells({ id: list.id, cells: [{ rowId: rows[0]!.id, columnId: TG, value: '' }] }), /LIST_COLUMN_LOCKED/);
  await assert.rejects(api.addRows({ id: list.id, rows: [{ id: newId(), cells: { [TG]: '5' } }] }), /LIST_COLUMN_LOCKED/);
  await api.setCells({ id: list.id, cells: [{ rowId: rows[0]!.id, columnId: PHONE, value: '+79991112233' }] });
  await api.addRows({ id: list.id, rows: [{ id: newId(), cells: { [PHONE]: '1' } }] });
  await api.removeRows({ id: list.id, rowIds: [rows[2]!.id] });
  assert.deepEqual((await cells()).map((c) => c[TG]), ['1001', '1002', undefined]);
  assert.equal((await d.lists.head(list.id))!.columns[0]!.locked, true);
});

test('dedupe keeps the first row value of a locked column', () => {
  const columns: ListColumn[] = [{ id: PHONE, title: '', type: 'phones' }, { id: NAME, title: '', type: 'text', locked: true }, { id: MAILS, title: '', type: 'text' }];
  const r = dedupeListRows(
    [{ id: 'a', cells: { [PHONE]: '1' } }, { id: 'b', cells: { [PHONE]: '1', [NAME]: 'x', [MAILS]: 'y' } }], columns,
    { columnId: PHONE, others: { [NAME]: { do: 'join', sep: ', ' } } },
  );
  assert.deepEqual(r.rows, [{ id: 'a', cells: { [PHONE]: '1', [MAILS]: 'y' } }]);
});

test('the search never writes to locked columns', () => {
  assert.deepEqual(listResultColumns(COLUMNS, new Set([TG, PHONE]), {}).map((c) => c.id), [PHONE]);
  assert.deepEqual(listMarkColumns([{ id: 'x', type: 'flag', locked: true }, { id: 'y', type: 'flag' }]).map((c) => c.id), ['y']);
});

test('search by one cell: kind by column type, nothing to search by gives an empty query', () => {
  const q = (type: string, value: string) => listCellQuery({ id: 'r', cells: value ? { c: value } : {} }, { id: 'c', type } as ListColumn);
  assert.deepEqual(q('phones', '+7 999 000-00-01'), { kind: 'phone', value: '+7 999 000-00-01' });
  assert.deepEqual(q('names', 'Орлов Виктор Андреевич'), { kind: 'name', value: 'Орлов Виктор Андреевич' });
  assert.deepEqual(q('regaddrs', 'Курган, Ленина 1'), { kind: 'addr', value: 'Курган, Ленина 1' });
  assert.equal(q('tgids', '@nick')!.value, '');
  assert.equal(q('phones', '')!.value, '');
  for (const type of ['text', 'textlist', 'flag', 'color', 'bdays']) assert.equal(q(type, '1'), null);
});

test('Telegram search by one cell: ID or nick, only in a Telegram ID column', () => {
  const q = (type: string, value: string) => listCellTgUser({ id: 'r', cells: value ? { c: value } : {} }, { id: 'c', type } as ListColumn);
  assert.equal(q('tgids', ' 1143789744 '), '1143789744');
  assert.equal(q('tgids', '@nick_name'), '@nick_name');
  assert.equal(q('tgids', 'https://t.me/nick_name'), '@nick_name');
  for (const v of ['', '-1001234567890', 'Иван']) assert.equal(q('tgids', v), '', v);
  assert.equal(q('phones', '79990000001'), null);
});

test('one row out of the finds; filled cells stay, text lists grow', () => {
  const cols: ListResultColumn[] = [{ id: PHONE, field: 'phones', multi: false }, { id: NAME, field: 'names', multi: false }];
  // Значения не смешиваются: телефон одного человека не попадает к имени другого.
  assert.deepEqual(bestLeakRow(leaks({ phones: ['79990000001'] }, { phones: ['79990000002'], names: ['Орлов Виктор'] }), cols), { [PHONE]: '79990000002', [NAME]: 'Орлов Виктор' });
  // Заполнено поровну — берётся значение, которое подтверждает больше записей.
  assert.deepEqual(bestLeakRow(leaks({ phones: ['79990000001'] }, { phones: ['79990000002'] }, { phones: ['+7 999 000-00-02'] }), cols), { [PHONE]: '79990000002' });
  assert.equal(bestLeakRow(leaks({ inns: ['1'] }), cols), null);

  const fill: ListResultColumn[] = [{ id: PHONE, field: 'phones', multi: false }, { id: MAILS, field: 'emails', multi: true }];
  const found = { [PHONE]: '79990000002', [MAILS]: 'A@x.example; b@x.example' };
  const next = fillListCells({ [PHONE]: '1', [MAILS]: 'a@x.example' }, found, fill);
  assert.deepEqual(next, { [MAILS]: 'a@x.example; b@x.example' });
  assert.deepEqual(fillListCells({ [PHONE]: '1', ...next }, found, fill), {});
});

test('results into the source list: rows are filled in place, never cleared or added', async (t) => {
  const { d, user, list, rows, req, open, cells } = await setup(t);
  // «Очистить» и строки «из исходных данных» для того же списка не действуют.
  await startListSearch(d, user, req({ targetMode: 'clear', keepUnfound: true, markColumnId: FLAG }));
  assert.equal((await cells()).length, 3);
  const { run } = await open();
  assert.ok('next' in run);
  const found = answer(leaks({ tgids: ['7'], phones: ['79991112233'], emails: ['b@x.example'] }));
  assert.equal(await run.apply(0, found), null);
  assert.equal(await run.apply(1, found), null);
  // Строку удалили, пока шёл поиск: записывать некуда, задание идёт дальше.
  await d.lists.removeRows(list.id, [rows[2]!.id]);
  assert.equal(await run.apply(2, found), null);
  assert.deepEqual(await cells(), [
    { [TG]: '1001', [PHONE]: '79991112233', [MAILS]: 'b@x.example', [FLAG]: '1' },
    { [TG]: '1002', [PHONE]: '+79990000000', [MAILS]: 'a@x.example; b@x.example', [FLAG]: '1' },
  ]);
  const p = run.progress() as { found: number; written: number };
  assert.deepEqual([p.found, p.written], [2, 2]);
});

test('filter for the source list sees the whole row, a name with several people writes nothing', async (t) => {
  const { d, user, list, rows, req, open, cells } = await setup(t);
  await d.lists.setCells(list.id, [{ rowId: rows[0]!.id, columnId: NAME, value: 'Орлов Виктор Андреевич' }]);
  await startListSearch(d, user, req({
    variants: [`name:${NAME}`], columns: [PHONE], checks: [{ kind: 'words', join: 'and', columnId: TG, words: ['1001'] }],
  }));
  const { run } = await open();
  assert.ok('next' in run);
  const who = (bday: string, phone: string) => ({ names: ['Орлов Виктор Андреевич'], bdays: [bday], phones: [phone] });
  assert.equal(await run.apply(0, answer(leaks(who('01.01.1980', '79990000001'), who('02.02.1990', '79990000002')))), null);
  assert.equal((await cells())[0]![PHONE], undefined);
  assert.equal((run.progress() as { ambiguous: number }).ambiguous, 1);
});

test('locking a result column stops a queued search', async (t) => {
  const { d, user, list, req, open } = await setup(t);
  await assert.rejects(startListSearch(d, user, req({ columns: [TG] })), /LIST_SEARCH_BAD/);
  await startListSearch(d, user, req());
  const now = (await d.lists.head(list.id))!;
  await d.lists.saveColumns(list.id, now.version, now.columns.map((c) => (c.id === PHONE ? { ...c, locked: true } : c)));
  const { run } = await open();
  assert.equal((run as { state?: string }).state, 'failed');
});
