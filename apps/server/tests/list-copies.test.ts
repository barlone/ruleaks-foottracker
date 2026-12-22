import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ListSearchRequest, listCopiesProblem, listPresetParams, newId } from '@ft/shared';
import type { Deps } from '../src/ports.ts';

// «Поиск списком»: колонки, которые берутся из исходного списка (ListSearchRequest.copies).

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { listSearchSteps, startListSearch } = await import('../src/search/listSearch.ts');

const [SRC, POST, SBDAY, FLAG] = [newId(), newId(), newId(), newId()];
const [PHONE, NOTE, TBDAY, TFLAG, INN] = [newId(), newId(), newId(), newId(), newId()];

async function setup(t: TestContext) {
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' }, gateway: {},
  } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  const { id } = await d.users.upsertByTgId({ tgId: '9101', username: null, displayName: 'u' });
  const owner = { id, tgId: '9101' };
  const make = async (columns: { id: string; title: string; type: string }[]) => {
    const l = await d.lists.create({ ownerId: owner.id, title: 'l', descriptionMd: '' });
    return d.lists.saveColumns(l.id, l.version, columns);
  };
  const source = await make([
    { id: SRC, title: '', type: 'phones' }, { id: POST, title: 'Должность', type: 'text' }, { id: SBDAY, title: '', type: 'bdays' }, { id: FLAG, title: '', type: 'flag' },
  ]);
  const target = await make([
    { id: PHONE, title: '', type: 'phones' }, { id: NOTE, title: 'Должность', type: 'text' }, { id: TBDAY, title: '', type: 'bdays' },
    { id: TFLAG, title: '', type: 'flag' }, { id: INN, title: '', type: 'inns' },
  ]);
  await d.lists.addRows(source.id, [
    { id: newId(), cells: { [SRC]: '79990000001', [POST]: 'Капитан', [SBDAY]: '01.02.1980', [FLAG]: '1' } },
    { id: newId(), cells: { [SRC]: '79990000002', [SBDAY]: '01.02.2020' } },
  ]);
  const req = (p: object) => ListSearchRequest.parse({
    sourceId: source.id, targetId: target.id, variants: [`phone:${SRC}`], filter: { start: null, count: null, cond: null }, targetMode: null,
    columns: [PHONE, NOTE, TBDAY, TFLAG, INN], mapping: {}, ...p,
  });
  return { d, owner, source, target, req };
}

const answer = (...inns: string[]) => ({
  outcomes: [{ ok: true, body: { job: { state: 'done', leaks: [{ leak: 'l', tuples: inns.map((inn, i) => ({ tuple: i, inns: [inn], bdays: ['31.12.1999'] })) }] } } }],
});
const copies = [{ from: POST, to: NOTE }, { from: SBDAY, to: TBDAY }, { from: FLAG, to: TFLAG }];

test('copied columns come from the source row, the search does not write them, the filter sees them', async (t) => {
  const { d, owner, source, target, req } = await setup(t);
  await startListSearch(d, owner, req({ copies, checks: [{ kind: 'age', join: 'and', op: 'gt', years: 18 }] }));
  // Правка исходного списка после запуска на идущий поиск не влияет.
  await d.lists.setCells(source.id, [{ rowId: (await d.lists.get(source.id))!.rows[0]!.id, columnId: POST, value: 'Майор' }]);
  const task = (await d.tasks.claim('r', ['list-search'], 1, 60_000, { ownerId: owner.id }))[0]!;
  const run = await listSearchSteps(d).open(task);
  assert.ok('next' in run);
  assert.equal(await run.apply(0, answer('500100732259', '7707083893')), null);
  // Возраст — по дате из исходного списка: 2020 год рождения фильтр не проходит, хотя в утечке 1999-й.
  assert.equal(await run.apply(1, answer('500100732259')), null);
  const rows = (await d.lists.get(target.id))!.rows.map((r) => r.cells);
  const same = { [NOTE]: 'Капитан', [TBDAY]: '01.02.1980', [TFLAG]: '1' };
  assert.deepEqual(rows.sort((a, b) => a[INN]!.localeCompare(b[INN]!)), [{ ...same, [INN]: '500100732259' }, { ...same, [INN]: '7707083893' }]);
});

test('a retyped copied column stops the search; bad copies are refused; an old preset still loads', async (t) => {
  const { d, owner, source, target, req } = await setup(t);
  await assert.rejects(startListSearch(d, owner, req({ copies: [{ from: POST, to: TFLAG }] })), /LIST_SEARCH_BAD/);
  await assert.rejects(startListSearch(d, owner, req({ copies: [{ from: POST, to: newId() }] })), /LIST_SEARCH_BAD/);
  assert.equal(listCopiesProblem([{ from: POST, to: NOTE }, { from: SRC, to: NOTE }], source.columns, target.columns), 'twice');
  const { copies: _none, ...old } = req({});
  assert.deepEqual(listPresetParams({ params: old })?.copies, []);

  await startListSearch(d, owner, req({ copies }));
  const now = (await d.lists.head(target.id))!;
  await d.lists.saveColumns(target.id, now.version, now.columns.map((c) => (c.id === NOTE ? { ...c, type: 'textlist' } : c)));
  const task = (await d.tasks.claim('r', ['list-search'], 1, 60_000, { ownerId: owner.id }))[0]!;
  assert.equal((await listSearchSteps(d).open(task) as { state?: string }).state, 'failed');
});
