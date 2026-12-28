import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { listPdfRows, newId, type DossierItem } from '@ft/shared';
import { initArchiveStore, storeMedia } from '../src/archive/store.ts';
import type { Deps } from '../src/ports.ts';
import { PgDossiers } from '../src/adapters/postgres/dossiers.ts';
import { PgInvestigations } from '../src/adapters/postgres/investigations.ts';
import { PgLists } from '../src/adapters/postgres/lists.ts';
import { PgUsers } from '../src/adapters/postgres/users.ts';
import { cluster } from './cluster.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { appRouter } = await import('../src/router.ts');
const { registerUserFiles } = await import('../src/user-files.ts');

const at = '2026-12-01T00:00:00.000Z';
const src = { reliability: 'B', credibility: '2', capturedAt: at } as const;

function memory() {
  return {
    ...memoryStore(null), notifier: null, soloUserId: null, scans: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'test' },
  } as unknown as Deps;
}
const user = async (d: Deps, tgId: string) => (await d.users.upsertByTgId({ tgId, username: null, displayName: tgId })).id;
/** Вызовы от имени пользователя; null — без входа. active = false — токен пользователя больше не действует. */
const api = (deps: Deps, id: string | null, active = true) =>
  appRouter.createCaller({ deps, req: { ip: '127.0.0.1' }, res: {}, sid: null, user: id ? { id, settings: {}, access: { active } } : null } as never);
const code = (message: string) => (e: Error) => e.message === message || (e as { code?: string }).code === message;

async function person(deps: Deps, ownerId: string, title: string, open: boolean) {
  const d = await deps.dossiers.create({ ownerId, kind: 'person', title, summaryMd: '' });
  return open ? deps.dossiers.update(d.id, d.version, { visibility: 'public' }) : d;
}

test('dossier: only the link opens it, closing kills the link, reopening gives another', async () => {
  const deps = memory();
  const [owner, other] = [await user(deps, '1'), await user(deps, '2')];
  const d = await person(deps, owner, 'Открытое', false);
  const me = api(deps, owner);
  assert.equal(d.publicToken, null);
  const open = await me.dossiers.setVisibility({ id: d.id, version: d.version, visibility: 'public' });
  const token = open.publicToken!;
  assert.match(token, /^[\w-]{32}$/);
  assert.equal((await api(deps, null).publicLink.get({ token })).kind, 'dossier');

  // Id публичного досье прав не даёт ни вошедшему, ни анониму.
  await assert.rejects(api(deps, other).dossiers.get({ id: d.id }), code('NOT_FOUND'));
  await assert.rejects(api(deps, null).dossiers.get({ id: d.id }), code('NO_SESSION'));
  await assert.rejects(api(deps, null).publicLink.get({ token: 'x'.repeat(32) }), code('PUBLIC_LINK_GONE'));

  // Правка и повторное «публичное» ссылку не меняют; тому, с кем поделились, она не видна.
  const same = await me.dossiers.setVisibility({ id: d.id, version: open.version, visibility: 'public' });
  assert.equal(same.publicToken, token);
  await deps.dossiers.setShares(d.id, [{ userId: other, displayName: '2', role: 'editor' }], owner, same.version, true);
  const seen = await api(deps, other).dossiers.get({ id: d.id });
  assert.equal(seen.publicToken, null);
  assert.equal(seen.visibility, 'public');

  // Закрыть можно и с истёкшим токеном доступа, открыть — нет.
  const closed = await api(deps, owner, false).dossiers.setVisibility({ id: d.id, version: seen.version, visibility: 'private' });
  assert.equal(closed.publicToken, null);
  await assert.rejects(api(deps, null).publicLink.get({ token }), code('PUBLIC_LINK_GONE'));
  await assert.rejects(api(deps, owner, false).dossiers.setVisibility({ id: d.id, version: closed.version, visibility: 'public' }), code('SUBSCRIPTION_INACTIVE'));
  const again = await me.dossiers.setVisibility({ id: d.id, version: closed.version, visibility: 'public' });
  assert.notEqual(again.publicToken, token);
  await deps.dossiers.remove(d.id);
  await assert.rejects(api(deps, null).publicLink.get({ token: again.publicToken! }), code('PUBLIC_LINK_GONE'));
});

test('dossier: the public page carries nothing internal and names only public dossiers of the same owner', async () => {
  const deps = memory();
  const [owner, other] = [await user(deps, '1'), await user(deps, '2')];
  const pub = await person(deps, owner, 'Публичный Сосед', true);
  const priv = await person(deps, owner, 'ЗАКРЫТЫЙ', false);
  const foreign = await person(deps, other, 'ЧУЖОЙ', true);
  const base = (n: number) => ({ id: newId(), position: n, createdAt: at });
  const items = [
    { ...base(0), type: 'attribute', key: 'phones', label: 'Телефон', value: '+79005550101', source: { ...src, kind: 'humint', ref: 'АГЕНТ', note: 'ВСТРЕЧА' } },
    { ...base(1), type: 'attribute', key: 'names', label: 'ФИО', value: 'Иванов Иван', source: { ...src, kind: 'search', ref: 'SNAPSHOT-ID', note: 'база' } },
    { ...base(2), type: 'snapshot', jobId: 'JOB-ID', section: 'attr', kind: 'phone', query: 'ЗАПРОС', deep: false, summary: 'найдено' },
    { ...base(3), type: 'link', kind: 'web', platform: 'web', url: 'https://example.com/', archives: [{ id: 'АРХИВ', by: owner, at, files: [] }] },
    { ...base(4), type: 'note', markdown: `[@Сосед](/dossiers/${pub.id}) и [@Кто-то](/dossiers/${priv.id}) и [@Чужой](/dossiers/${foreign.id})` },
  ] as unknown as DossierItem[];
  const group = await deps.dossiers.create({ ownerId: owner, kind: 'group', title: 'Группа', summaryMd: 'сводка' });
  await deps.dossiers.addItems(group.id, items, owner);
  let g = (await deps.dossiers.get(group.id))!;
  g = await deps.dossiers.update(g.id, g.version, { visibility: 'public', memberIds: [pub.id, priv.id, foreign.id] });

  const page = await api(deps, null).publicLink.get({ token: g.publicToken! });
  assert.ok(page.kind === 'dossier');
  assert.deepEqual(page.members.map((m) => [m.title, m.token]), [['Публичный Сосед', pub.publicToken]]);
  const note = page.dossier.items.find((i) => i.type === 'note')!;
  assert.equal(note.type === 'note' && note.markdown, `[@Сосед](/p/${pub.publicToken}) и @Кто-то и @Чужой`);
  const text = JSON.stringify(page);
  for (const secret of [owner, other, priv.id, foreign.id, foreign.publicToken!, 'ЗАКРЫТЫЙ', 'ЧУЖОЙ', 'АГЕНТ', 'ВСТРЕЧА', 'SNAPSHOT-ID', 'JOB-ID', 'ЗАПРОС', 'АРХИВ', g.uid]) {
    assert.ok(!text.includes(secret), `на публичной странице есть ${secret}`);
  }
  assert.ok(text.includes('+79005550101'));

  const pdf = await api(deps, null).publicLink.exportPdf({ token: g.publicToken! });
  assert.match(pdf.fileName, /^Группа .*\.pdf$/);
  assert.equal(Buffer.from(pdf.data, 'base64').subarray(0, 5).toString(), '%PDF-');
});

test('investigation: the link works without a session, the id does not; nodes keep only public dossiers', async () => {
  const deps = memory();
  const [owner, other] = [await user(deps, '1'), await user(deps, '2')];
  const pub = await person(deps, owner, 'Открытый', true);
  const priv = await person(deps, owner, 'ЗАКРЫТЫЙ', false);
  let inv = await deps.investigations.create({ ownerId: owner, title: 'Дело', descriptionMd: '' });
  const node = (label: string, dossierId: string) => ({ id: newId(), type: 'person' as const, label, dossierId, parentId: null, props: {}, position: { x: 0, y: 0 } });
  inv = await deps.investigations.saveGraph(inv.id, inv.version, [node('А', pub.id), node('Б', priv.id)], []);
  inv = await deps.investigations.update(inv.id, inv.version, { visibility: 'public' });

  const page = await api(deps, null).publicLink.get({ token: inv.publicToken! });
  assert.ok(page.kind === 'investigation');
  assert.deepEqual(page.investigation.nodes.map((n) => n.dossierId), [pub.id, null]);
  assert.deepEqual(Object.values(page.dossiers).map((x) => x.token), [pub.publicToken]);
  assert.ok(!JSON.stringify(page).includes(priv.id) && !JSON.stringify(page).includes(owner));

  await assert.rejects(api(deps, null).investigations.get({ id: inv.id }), code('NO_SESSION'));
  // Вошедшие видят публичное расследование в общем списке, но без ссылки и без права правки.
  const seen = await api(deps, other).investigations.get({ id: inv.id });
  assert.deepEqual([seen.role, seen.publicToken], ['viewer', null]);
  await assert.rejects(api(deps, other).investigations.setVisibility({ id: inv.id, version: inv.version, visibility: 'private' }), code('NO_RIGHTS'));
  assert.ok((await api(deps, null).publicLink.exportPdf({ token: inv.publicToken! })).data.length > 1000);
});

test('list: page and PDF, long lists are cut in the PDF, wide ones become cards', async () => {
  const deps = memory();
  const owner = await user(deps, '1');
  for (const width of [3, 7, 12]) {
    const columns = Array.from({ length: width }, (_, i) => ({ id: newId(), title: `К${i}`, type: ['text', 'flag', 'color', 'textlist'][i % 4]! }));
    const value = (type: string) => ({ text: 'значение', flag: '1', color: '#ff0000', textlist: 'а; б' })[type]!;
    const rows = Array.from({ length: 30 }, () => ({ id: newId(), cells: Object.fromEntries(columns.map((c) => [c.id, value(c.type)])) }));
    let l = await deps.lists.create({ ownerId: owner, title: 'Список', descriptionMd: '', columns: columns as never, rows });
    l = await deps.lists.update(l.id, l.version, { visibility: 'public' });
    const page = await api(deps, null).publicLink.get({ token: l.publicToken! });
    assert.ok(page.kind === 'list' && page.list.rows.length === 30);
    assert.ok(!JSON.stringify(page).includes(owner));
    assert.equal(Buffer.from((await api(deps, null).publicLink.exportPdf({ token: l.publicToken! })).data, 'base64').subarray(0, 5).toString(), '%PDF-');
    await assert.rejects(api(deps, null).lists.get({ id: l.id }), code('NO_SESSION'));
  }
  assert.deepEqual([listPdfRows(0), listPdfRows(8), listPdfRows(50)], [2000, 2000, 320]);
});

test('server-stored media: served by the public token only while the link is open', async (t) => {
  const deps = memory();
  const dir = await mkdtemp(join(tmpdir(), 'ds-public-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await initArchiveStore(deps, dir, () => {});
  const owner = await user(deps, '1');
  await deps.archiveStore.setQuota([owner], 10 * 1024 * 1024, owner);
  let d = await person(deps, owner, 'С фото', true);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const saved = await storeMedia(deps, owner, { dossierId: d.id }, Readable.from([png]), png.length, new AbortController().signal);
  d = await deps.dossiers.addItems(d.id, [{ id: newId(), position: 0, createdAt: at, type: 'media', url: saved.url }] as DossierItem[], owner);
  const page = await api(deps, null).publicLink.get({ token: d.publicToken! });
  const item = page.kind === 'dossier' ? page.dossier.items[0]! : null;
  const url = item?.type === 'media' ? item.url : '';
  assert.equal(url, `/user-files/public/${d.publicToken}/${saved.id}`);

  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie, { secret: 'x'.repeat(32) });
  registerUserFiles(app, deps);
  const got = await app.inject(url);
  assert.equal(got.statusCode, 200);
  assert.deepEqual(got.rawPayload, png);
  assert.match(String(got.headers['cache-control']), /no-store/);
  assert.equal((await app.inject(saved.url)).statusCode, 401);
  assert.equal((await app.inject(`/user-files/public/${'x'.repeat(32)}/${saved.id}`)).statusCode, 404);
  await deps.dossiers.update(d.id, d.version, { visibility: 'shared' });
  assert.equal((await app.inject(url)).statusCode, 404);
});

test('PostgreSQL: token is issued, kept, erased and looked up', {
  skip: process.env.FT_TEST_PG_BIN ? false : 'Set FT_TEST_PG_BIN to a PostgreSQL 18 bin directory',
}, async (t) => {
  const pg = await cluster(process.env.FT_TEST_PG_BIN!);
  t.after(pg.close);
  const ownerId = (await new PgUsers(pg.pool).upsertByTgId({ tgId: '1', username: null, displayName: '1' })).id;
  const dossiers = new PgDossiers(pg.pool);
  const investigations = new PgInvestigations(pg.pool);
  const lists = new PgLists(pg.pool);
  const cases = [
    [dossiers, await dossiers.create({ ownerId, kind: 'person', title: 'Д', summaryMd: '' })],
    [investigations, await investigations.create({ ownerId, title: 'Р', descriptionMd: '' })],
    [lists, await lists.create({ ownerId, title: 'С', descriptionMd: '' })],
  ] as const;
  for (const [r, created] of cases) {
    const repo = r as unknown as { update(id: string, v: number, p: object): Promise<{ version: number; publicToken: string | null }>; findPublic(t: string): Promise<string | null> };
    const a = await repo.update(created.id, created.version, { visibility: 'public' });
    assert.equal(await repo.findPublic(a.publicToken!), created.id);
    const b = await repo.update(created.id, a.version, { visibility: 'public', title: 'Х' });
    assert.equal(b.publicToken, a.publicToken);
    const c = await repo.update(created.id, b.version, { visibility: 'shared' });
    assert.equal(c.publicToken, null);
    assert.equal(await repo.findPublic(a.publicToken!), null);
  }
  assert.equal((await dossiers.heads([cases[0][1].id]))[0]!.publicToken, null);
});
