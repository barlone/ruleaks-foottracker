import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { GUEST_MAX, guestBotLink, newId, type DossierItem, type GuestGrant, type GuestLink } from '@ft/shared';
import { initArchiveStore, storeMedia } from '../src/archive/store.ts';
import type { Deps, GuestRepo } from '../src/ports.ts';
import { PgDossiers } from '../src/adapters/postgres/dossiers.ts';
import { PgGuests } from '../src/adapters/postgres/guests.ts';
import { PgUsers } from '../src/adapters/postgres/users.ts';
import { cluster } from './cluster.ts';

const SECRET = 's'.repeat(40);
process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
process.env.FT_TELEGRAM_LOGIN_SECRET = SECRET;
const { memoryStore } = await import('../src/deps.ts');
const { appRouter } = await import('../src/router.ts');
const { registerUserFiles } = await import('../src/user-files.ts');
const { makeGuestLink, signGuestLink } = await import('../src/guest/link.ts');
const { makeLoginLink } = await import('../src/adapters/login-link.ts');

const memory = () => ({
  ...memoryStore(null), notifier: null, soloUserId: null, scans: null,
  bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'test' },
}) as unknown as Deps;
const GUEST = '777000111';
const code = (message: string) => (e: Error) => e.message === message;

async function owner(deps: Deps, tgId = '1') {
  return { id: (await deps.users.upsertByTgId({ tgId, username: null, displayName: tgId })).id, tgId };
}
/** Вызовы вошедшего пользователя. */
const api = (deps: Deps, u: { id: string; tgId: string }, active = true) =>
  appRouter.createCaller({ deps, req: { ip: '127.0.0.1', cookies: {} }, res: {}, sid: null, user: { ...u, settings: {}, access: { active } } } as never);
/** Браузер без входа: помнит cookie, как настоящий. */
function browser(deps: Deps) {
  const jar: Record<string, string> = {};
  const req = { ip: '127.0.0.1', cookies: jar, unsignCookie: (v: string) => ({ valid: true, value: v }) };
  const res = { setCookie: (name: string, value: string) => { jar[name] = value; } };
  const { guest, auth, dossiers } = appRouter.createCaller({ deps, req, res, sid: null, user: null } as never);
  return { jar, guest, auth, dossiers };
}
const params = (url: string): GuestLink => {
  const u = new URL(url);
  return { code: u.pathname.split('/')[2]!, ...Object.fromEntries(u.searchParams) } as GuestLink;
};
const fromBot = (g: GuestGrant, tg = g.tgId, now?: number) => params(makeGuestLink(SECRET, 'https://site.test', g.code, tg, { name: 'Иван Гость', nick: 'ivan' }, now));

test('guest opens the dossier through the bot link; nobody else does', async () => {
  const deps = memory();
  const me = await owner(deps);
  const d = await deps.dossiers.create({ ownerId: me.id, kind: 'person', title: 'Досье', summaryMd: 'сводка' });
  const target = { kind: 'dossier' as const, id: d.id };
  const g = await api(deps, me).guests.grant({ ...target, target: GUEST, days: 7 });
  assert.match(guestBotLink('bot', g.code), /^https:\/\/t\.me\/bot\?start=g_[\w-]{32}$/);
  assert.equal((await deps.dossiers.get(d.id))!.visibility, 'shared', 'личное становится общим');
  assert.equal(Math.round((Date.parse(g.expiresAt) - Date.now()) / 86_400_000), 7);

  const b = browser(deps);
  await assert.rejects(b.guest.get({ code: g.code }), code('GUEST_SESSION'));
  // Чужой Telegram ID с верной подписью, подмена ID и кода, ссылка входа вместо гостевой.
  await assert.rejects(b.guest.open(fromBot(g, '999')), code('GUEST_CLOSED'));
  await assert.rejects(b.guest.open({ ...fromBot(g, '999'), tg: GUEST }), code('GUEST_BAD_LINK'));
  await assert.rejects(b.guest.open({ ...fromBot(g), code: 'x'.repeat(32) }), code('GUEST_BAD_LINK'));
  await assert.rejects(b.guest.open({ ...params(makeLoginLink(SECRET, 'https://site.test', GUEST)), code: g.code }), code('GUEST_BAD_LINK'));
  await assert.rejects(b.guest.open(fromBot(g, GUEST, Date.now() - 10 * 60_000)), code('GUEST_LINK_EXPIRED'));
  const { code: _code, ...asLogin } = fromBot(g);
  await assert.rejects(b.auth.loginWithLink(asLogin), code('BAD_LINK'), 'гостевая ссылка не вводит на сайт');
  assert.deepEqual(b.jar, {});

  const link = fromBot(g);
  await b.guest.open(link);
  const page = await b.guest.get({ code: g.code });
  assert.ok(page.kind === 'dossier' && page.dossier.title === 'Досье');
  assert.ok(!JSON.stringify(page).includes(me.id));
  await assert.rejects(b.dossiers.get({ id: d.id }), code('NO_SESSION'), 'сеанс гостя — не вход на сайт');
  assert.equal(await deps.users.findByTgId(GUEST), null, 'гость не становится пользователем');

  // Пересланная использованная ссылка и чужой браузер.
  await assert.rejects(browser(deps).guest.open(link), code('GUEST_LINK_USED'));
  await assert.rejects(browser(deps).guest.get({ code: g.code }), code('GUEST_SESSION'));

  const [seen] = (await api(deps, me).guests.list(target)).guests;
  assert.equal(seen!.name, 'Иван Гость @ivan');
  assert.ok(seen!.openedAt);
  assert.equal(Buffer.from((await b.guest.exportPdf({ code: g.code })).data, 'base64').subarray(0, 5).toString(), '%PDF-');
});

test('revoking, expiry and closing the object act at once', async () => {
  const deps = memory();
  const me = await owner(deps);
  const other = await owner(deps, '2');
  let l = await deps.lists.create({ ownerId: me.id, title: 'Список', descriptionMd: '' });
  const inv = await deps.investigations.create({ ownerId: me.id, title: 'Дело', descriptionMd: '' });
  const target = { kind: 'list' as const, id: l.id };
  const g = await api(deps, me).guests.grant({ ...target, target: GUEST, days: 1 });
  const gi = await api(deps, me).guests.grant({ kind: 'investigation', id: inv.id, target: GUEST, days: 1 });
  const b = browser(deps);
  await b.guest.open(fromBot(g));
  await b.guest.open(fromBot(gi));
  // Одна cookie открывает оба объекта, выданных гостю.
  assert.equal((await b.guest.get({ code: g.code })).kind, 'list');
  assert.equal((await b.guest.get({ code: gi.code })).kind, 'investigation');

  // Повторная выдача продлевает, код прежний.
  const again = await api(deps, me).guests.grant({ ...target, target: GUEST, days: 30 });
  assert.equal(again.code, g.code);
  assert.ok(again.expiresAt > g.expiresAt);

  l = (await deps.lists.get(l.id))!;
  l = await deps.lists.update(l.id, l.version, { visibility: 'private' });
  await assert.rejects(b.guest.get({ code: g.code }), code('GUEST_CLOSED'));
  await deps.lists.update(l.id, l.version, { visibility: 'shared' });
  await b.guest.get({ code: g.code });

  // Чужой не видит и не отзывает; владелец отзывает и без действующего доступа, а выдать без него не может.
  await assert.rejects(api(deps, other).guests.list(target), code('NOT_FOUND'));
  await assert.rejects(api(deps, other).guests.revoke({ ...target, guestId: g.id }), code('NOT_FOUND'));
  await assert.rejects(api(deps, me, false).guests.grant({ ...target, target: '5', days: 7 }), code('SUBSCRIPTION_INACTIVE'));
  await api(deps, me, false).guests.revoke({ ...target, guestId: g.id });
  await assert.rejects(b.guest.get({ code: g.code }), code('GUEST_SESSION'));
  await assert.rejects(b.guest.open(fromBot(g)), code('GUEST_CLOSED'));

  await deps.guests.grant({ kind: 'investigation', objectId: inv.id, tgId: GUEST, code: gi.code, days: -1 }, me.id);
  await assert.rejects(b.guest.get({ code: gi.code }), code('GUEST_SESSION'));
});

test('grant refuses bad targets and too many guests', async () => {
  const deps = memory();
  const me = await owner(deps, '100');
  const d = await deps.dossiers.create({ ownerId: me.id, kind: 'person', title: 'Д', summaryMd: '' });
  const grant = (target: string) => api(deps, me).guests.grant({ kind: 'dossier', id: d.id, target, days: 7 });
  await assert.rejects(grant('@nick'), code('GUEST_BAD_ID'));
  await assert.rejects(grant('100'), code('SELF_SHARE'));
  for (let i = 0; i < GUEST_MAX; i++) await grant(String(1000 + i));
  await assert.rejects(grant('5000'), code('GUEST_LIMIT'));
  await grant('1000');
});

test('server-stored media goes only to the browser with the guest session', async (t) => {
  const deps = memory();
  const dir = await mkdtemp(join(tmpdir(), 'ds-guest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await initArchiveStore(deps, dir, () => {});
  const me = await owner(deps);
  await deps.archiveStore.setQuota([me.id], 10 * 1024 * 1024, me.id);
  const d = await deps.dossiers.create({ ownerId: me.id, kind: 'person', title: 'Фото', summaryMd: '' });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const saved = await storeMedia(deps, me.id, { dossierId: d.id }, Readable.from([png]), png.length, new AbortController().signal);
  await deps.dossiers.addItems(d.id, [{ id: newId(), position: 0, createdAt: new Date().toISOString(), type: 'media', url: saved.url }] as DossierItem[], me.id);
  const g = await api(deps, me).guests.grant({ kind: 'dossier', id: d.id, target: GUEST, days: 7 });
  const b = browser(deps);
  await b.guest.open(fromBot(g));
  const page = await b.guest.get({ code: g.code });
  const item = page.kind === 'dossier' ? page.dossier.items[0]! : null;
  const url = item?.type === 'media' ? item.url : '';
  assert.equal(url, `/user-files/guest/${g.code}/${saved.id}`);

  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie, { secret: 'x'.repeat(32) });
  registerUserFiles(app, deps);
  const [name, sid] = Object.entries(b.jar)[0]!;
  const cookies = { [name]: app.signCookie(sid) };
  assert.deepEqual((await app.inject({ url, cookies })).rawPayload, png);
  assert.equal((await app.inject(url)).statusCode, 404);
  assert.equal((await app.inject({ url, cookies: { [name]: sid } })).statusCode, 404, 'cookie без подписи');
  assert.equal((await app.inject({ url: saved.url, cookies })).statusCode, 401);
  await deps.guests.revoke('dossier', d.id, g.id);
  assert.equal((await app.inject({ url, cookies })).statusCode, 404);
});

test('PostgreSQL: grants and sessions', {
  skip: process.env.FT_TEST_PG_BIN ? false : 'Set FT_TEST_PG_BIN to a PostgreSQL 18 bin directory',
}, async (t) => {
  const pg = await cluster(process.env.FT_TEST_PG_BIN!);
  t.after(pg.close);
  const me = (await new PgUsers(pg.pool).upsertByTgId({ tgId: '1', username: null, displayName: '1' })).id;
  const d = await new PgDossiers(pg.pool).create({ ownerId: me, kind: 'person', title: 'Д', summaryMd: '' });
  const repo: GuestRepo = new PgGuests(pg.pool);
  const base = { kind: 'dossier' as const, objectId: d.id, tgId: GUEST };
  const g = await repo.grant({ ...base, code: 'a'.repeat(32), days: 7 }, me);
  const same = await repo.grant({ ...base, code: 'b'.repeat(32), days: 30 }, me);
  assert.deepEqual([same.id, same.code], [g.id, g.code]);
  const want = { id: g.id, kind: 'dossier', objectId: d.id, tgId: GUEST };
  assert.deepEqual(await repo.byCode(g.code, GUEST), want);
  assert.equal(await repo.byCode(g.code, '2'), null);
  const sid = await repo.openSession(null, g.id, 'Иван', 60_000);
  assert.equal(await repo.openSession(sid, g.id, null, 60_000), sid);
  assert.deepEqual(await repo.bySession(sid, g.code), want);
  assert.equal(await repo.bySession('другой', g.code), null);
  await repo.opened(g.id);
  const [row] = await repo.list('dossier', d.id);
  assert.equal(row!.name, 'Иван');
  assert.ok(row!.openedAt);
  await repo.grant({ ...base, code: g.code, days: -1 }, me);
  assert.equal(await repo.bySession(sid, g.code), null);
  await repo.revoke('dossier', d.id, g.id);
  assert.deepEqual(await repo.list('dossier', d.id), []);
  assert.equal((await pg.pool.query('SELECT 1 FROM guest_sessions')).rowCount, 0);
});

test('signature is the one the bot computes', () => {
  // То же значение проверяет бот (dsStalker-bot, tests/test_guest.py).
  const l = { code: 'Ab-_'.repeat(8), tg: '123456789', ts: '1700000000', n: 'abcdefgh12345678', name: 'Иван Гость', nick: 'ivan' };
  assert.equal(signGuestLink('x'.repeat(40), l), 'cbTtuuEKkVCoJzW3XLGGbLmA6CZBzHtOB2dAdcDaUc4');
});
