import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ListSearchRequest, listPresetParams, newId, singlePerson, type LeakCard } from '@ft/shared';
import type { Deps } from '../src/ports.ts';

// «Поиск списком», варианты поиска по ФИО (с датой рождения и без): писать только единственного человека (ListSearchRequest.ambiguity).

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { listSearchSteps, startListSearch } = await import('../src/search/listSearch.ts');

type Rec = { names?: string[]; bdays?: string[]; inns?: string[]; phones?: string[] };
const cards = (...recs: Rec[]): LeakCard[] => [{ leak: 'l', tuples: recs.map((r, i) => ({ tuple: i, ...r })) }];
const IVAN = 'Иванов Иван Иванович';
const [D1, D2] = ['01.02.1980', '03.04.1990'];

test('one person: the same date in any notation, partial names and initials; anything else is ambiguous', () => {
  const state = (...recs: Rec[]) => singlePerson(cards(...recs)).state;
  assert.equal(state(), 'none');
  assert.equal(state({ names: [IVAN], bdays: [D1] }, { names: ['ИВАНОВ ИВАН'], bdays: ['1980-02-01'] }, { names: ['Иванов И.И.'], bdays: [D1] }, { names: [IVAN] }), 'single');
  assert.equal(state({ names: [IVAN], bdays: [D1] }, { names: ['Иван Иванов Иванович'], bdays: [D1] }, { names: ['Иваноф Иван Ивановичь'], bdays: [D1] }), 'single');
  assert.equal(state({ names: [IVAN], bdays: [D1] }, { names: [IVAN], bdays: [D2] }), 'many');
  assert.equal(state({ names: [IVAN], bdays: [D1, D2] }), 'many');
  assert.equal(state({ names: ['Иванов И И'], bdays: [D1] }, { names: [IVAN], bdays: [D1] }, { names: ['Иванов Игорь Ильич'], bdays: [D1] }), 'many');
  assert.equal(state({ names: [IVAN] }, { phones: ['79990000001'] }), 'undated');
  assert.equal(state({ bdays: [D1] }), 'undated');
  // Запись без даты с чужим ФИО (поиск по инициалам) — не этого человека; ФИО с инициалами приводится к полному.
  const one = singlePerson(cards({ names: ['Иванов И.И.'] }, { names: ['Иванов Игорь Ильич'] }, { names: [IVAN], bdays: [D1] }));
  assert.ok(one.state === 'single');
  assert.deepEqual(one.leaks[0]!.tuples!.map((x) => x.names), [[IVAN], [IVAN]]);
});

const [SNAME, SPHONE, POST, DONE, SBDAY] = [newId(), newId(), newId(), newId(), newId()];
const [NAME, BDAY, INN, NOTE] = [newId(), newId(), newId(), newId()];
const VARIANT = `name:${SNAME}`;
const DATED = `name+bdays:${SNAME}:${SBDAY}`;

async function setup(t: TestContext) {
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' }, gateway: {},
  } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  const { id } = await d.users.upsertByTgId({ tgId: '9102', username: null, displayName: 'u' });
  const owner = { id, tgId: '9102' };
  const make = async (columns: { id: string; title: string; type: string }[]) => {
    const l = await d.lists.create({ ownerId: owner.id, title: 'l', descriptionMd: '' });
    return d.lists.saveColumns(l.id, l.version, columns);
  };
  const source = await make([
    { id: SNAME, title: '', type: 'names' }, { id: SPHONE, title: '', type: 'phones' }, { id: POST, title: 'Должность', type: 'text' }, { id: DONE, title: '', type: 'flag' }, { id: SBDAY, title: '', type: 'bdays' },
  ]);
  const target = await make([
    { id: NAME, title: '', type: 'names' }, { id: BDAY, title: '', type: 'bdays' }, { id: INN, title: '', type: 'inns' }, { id: NOTE, title: 'Должность', type: 'text' },
  ]);
  await d.lists.addRows(source.id, [{ id: newId(), cells: { [SNAME]: 'Иванов Иван', [SPHONE]: '79990000001', [POST]: 'Капитан', [SBDAY]: '1.2.1980' } }]);
  const req = (p: object) => ListSearchRequest.parse({
    sourceId: source.id, targetId: target.id, variants: [VARIANT], filter: { start: null, count: null, cond: null }, targetMode: 'clear',
    columns: [NAME, BDAY, INN], mapping: {}, copies: [{ from: POST, to: NOTE }], markColumnId: DONE, ...p,
  });
  /** Поиск по единственной строке с такими ответами шлюза → строки результата и счётчики. */
  const run = async (p: object, ...jobs: { leaks: LeakCard[]; truncated?: boolean }[]) => {
    await startListSearch(d, owner, req(p));
    const task = (await d.tasks.claim('r', ['list-search'], 1, 60_000, { ownerId: owner.id }))[0]!;
    const steps = await listSearchSteps(d).open(task);
    assert.ok('next' in steps);
    assert.equal(await steps.apply(0, { outcomes: jobs.map((job) => ({ ok: true, body: { job: { state: 'done', ...job } } })) }), null);
    const progress = steps.progress() as Record<string, number>;
    await d.tasks.finish(task.id, 'r', { state: 'done', error: null, progress } as never, null as never);
    return { rows: (await d.lists.get(target.id))!.rows.map((r) => r.cells), progress };
  };
  return { d, owner, req, run };
}

const one = cards({ names: [IVAN], bdays: [D1], inns: ['500100732259'] });
const two = cards({ names: [IVAN], bdays: [D1] }, { names: [IVAN], bdays: [D2] });

test('list search writes a name without a date only when it is one person', async (t) => {
  const { run } = await setup(t);
  const src = { [NAME]: 'Иванов Иван', [NOTE]: 'Капитан' };
  const found = { [NAME]: IVAN, [BDAY]: D1, [INN]: '500100732259', [NOTE]: 'Капитан' };
  const skip = { ambiguity: { [VARIANT]: 'skip' } };
  const source = { ambiguity: { [VARIANT]: 'source' } };

  assert.equal((await run({}, { leaks: two })).rows.length, 2);
  for (const rule of [skip, source]) {
    const r = await run(rule, { leaks: one });
    assert.deepEqual(r.rows, [found]);
    assert.equal(r.progress.ambiguous, 0);
    // Ничего не найдено — это не неоднозначность.
    assert.deepEqual((await run(rule, { leaks: [] })).rows, []);
  }
  // Один человек — одна строка, даже если в утечках у него два ИНН; без правила таких строк две.
  const twoInns = cards({ names: [IVAN], bdays: [D1], inns: ['500100732259'] }, { names: [IVAN], bdays: [D1], inns: ['500100732259'] }, { names: [IVAN], bdays: [D1], inns: ['7707083893'] });
  assert.equal((await run({}, { leaks: twoInns })).rows.length, 2);
  assert.deepEqual((await run(skip, { leaks: twoInns })).rows, [found]);
  const none = await run(skip, { leaks: two });
  assert.deepEqual(none.rows, []);
  assert.deepEqual([none.progress.ambiguous, none.progress.marked, none.progress.found], [1, 1, 0]);
  const kept = await run(source, { leaks: two, truncated: true });
  assert.deepEqual(kept.rows, [src]);
  // Несколько людей видно и в обрезанном ответе — строка обработана; единственный в обрезанном — не доказан.
  assert.deepEqual([kept.progress.found, kept.progress.written, kept.progress.marked, kept.progress.truncated], [0, 1, 1, 0]);
  const cut = await run(source, { leaks: one, truncated: true });
  assert.deepEqual(cut.rows, [src]);
  assert.deepEqual([cut.progress.ambiguous, cut.progress.marked, cut.progress.truncated], [1, 0, 1]);
  // Фильтр строк действует и на строку из исходного списка.
  assert.deepEqual((await run({ ...source, checks: [{ kind: 'column', join: 'and', op: 'filled', columnId: INN }] }, { leaks: two })).rows, []);

  // Другой вариант поиска нашёл человека: пишется найденное им, отдельной строки из исходного списка нет.
  const byPhone = cards({ names: [IVAN], inns: ['7707083893'] }).map((c) => ({ ...c, leak: 'p' }));
  const both = await run({ ...source, variants: [VARIANT, `phone:${SPHONE}`] }, { leaks: byPhone }, { leaks: two });
  assert.deepEqual(both.rows, [{ [NAME]: IVAN, [INN]: '7707083893', [NOTE]: 'Капитан' }]);
});

test('the same rule for a name with a date: namesakes born on one day are ambiguous', async (t) => {
  const { run } = await setup(t);
  const namesakes = cards({ names: [IVAN], bdays: [D1], inns: ['500100732259'] }, { names: ['Иванов Иван Петрович'], bdays: [D1] });
  for (const rule of ['skip', 'source']) {
    const r = await run({ variants: [DATED], ambiguity: { [DATED]: rule } }, { leaks: one });
    assert.deepEqual(r.rows, [{ [NAME]: IVAN, [BDAY]: D1, [INN]: '500100732259', [NOTE]: 'Капитан' }]);
  }
  assert.equal((await run({ variants: [DATED] }, { leaks: namesakes })).rows.length, 2);
  const none = await run({ variants: [DATED], ambiguity: { [DATED]: 'skip' } }, { leaks: namesakes });
  assert.deepEqual([none.rows, none.progress.ambiguous, none.progress.marked], [[], 1, 1]);
  // Из исходного списка — ФИО и дата рождения, с которой шёл поиск.
  const kept = await run({ variants: [DATED], ambiguity: { [DATED]: 'source' } }, { leaks: namesakes });
  assert.deepEqual(kept.rows, [{ [NAME]: 'Иванов Иван', [BDAY]: D1, [NOTE]: 'Капитан' }]);
});

test('the rule is refused for other variants; an old preset loads without it', async (t) => {
  const { d, owner, req } = await setup(t);
  await assert.rejects(startListSearch(d, owner, req({ variants: [`phone:${SPHONE}`], ambiguity: { [`phone:${SPHONE}`]: 'skip' } })), /LIST_SEARCH_BAD/);
  await assert.rejects(startListSearch(d, owner, req({ variants: [`phone:${SPHONE}`], ambiguity: { [VARIANT]: 'skip' } })), /LIST_SEARCH_BAD/);
  const { ambiguity: _none, ...old } = req({});
  assert.deepEqual(listPresetParams({ params: old })?.ambiguity, {});
});
