import assert from 'node:assert/strict';
import net from 'node:net';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { BARE_URL_TOKENIZER, bareUrl, isUuid, newId } from '@ft/shared';
import { MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import { json } from '../src/adapters/postgres/db.ts';
import { PgDossiers } from '../src/adapters/postgres/dossiers.ts';
import { PgSearches } from '../src/adapters/postgres/searches.ts';
import { TransientSearches } from '../src/adapters/postgres/transient-searches.ts';
import { PgUsers } from '../src/adapters/postgres/users.ts';
import { mailHostsUnknown } from '../src/email/dns.ts';
import { checkMailbox } from '../src/email/smtp.ts';
import { gamesApi } from '../src/google/playgames.ts';
import type { GoogleSession } from '../src/google/session.ts';
import { markdownToPdf } from '../src/pdf/markdown.ts';
import type { Deps } from '../src/ports.ts';
import { cluster } from './cluster.ts';

// Исправления четвёртого аудита, третья часть (находки 37–64, первая группа).

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { dossiersRouter } = await import('../src/routers/dossiers.ts');

const until = async (ok: () => unknown) => {
  for (let i = 0; !ok(); i++) {
    if (i > 400) throw new Error('не дождались');
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('37: a new attribute type breaks the pair instead of blocking later edits', async () => {
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' },
  } as unknown as Deps;
  const owner = (await d.users.upsertByTgId({ tgId: '37', displayName: 'A' })).id;
  const api = dossiersRouter.createCaller({ deps: d, user: { id: owner, settings: {}, access: { active: true } }, sessionId: 's', ip: 'test' } as never);
  const { id } = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const attr = async (key: string, value: string) => {
    const r = await api.addItem({ id, item: { type: 'attribute', key, label: key, value } as never });
    return r.items.find((i) => i.type === 'attribute' && i.value === value)!.id;
  };
  const item = async (itemId: string) => {
    const i = (await d.dossiers.get(id))!.items.find((x) => x.id === itemId)!;
    assert.ok(i.type === 'attribute');
    return i;
  };
  const [name, bday, phone] = [await attr('names', 'Иванов Иван'), await attr('bdays', '01.01.1980'), await attr('phones', '79990000000')];
  const link = () => api.setItemView({ id, itemId: bday, view: { parentId: name } });

  await link();
  assert.equal((await item(bday)).parentId, name);
  // Правка без смены типа пару не трогает.
  await api.updateItem({ id, item: { ...await item(bday), value: '02.01.1980' } });
  assert.equal((await item(bday)).parentId, name);
  // Другой тип у родителя.
  await api.updateItem({ id, item: { ...await item(name), key: 'custom', label: 'x' } });
  assert.equal((await item(bday)).parentId, undefined);
  await api.updateItem({ id, item: { ...await item(name), key: 'names', label: 'names' } });
  // Другой тип у подчинённого.
  await link();
  await api.updateItem({ id, item: { ...await item(bday), key: 'custom', label: 'y' } });
  assert.equal((await item(bday)).parentId, undefined);
  await api.updateItem({ id, item: { ...await item(bday), key: 'bdays', label: 'bdays' } });
  // Негодная пара, сохранённая до исправления: и вид, и значение правятся.
  for (const edit of [
    async () => api.setItemView({ id, itemId: bday, view: { color: '#ff0000' } }),
    async () => api.updateItem({ id, item: { ...await item(bday), value: '03.01.1980' } }),
  ]) {
    await d.dossiers.updateItem(id, { ...await item(bday), parentId: phone });
    await edit();
    assert.equal((await item(bday)).parentId, undefined);
  }
  assert.deepEqual([(await item(bday)).color, (await item(bday)).value], ['#ff0000', '03.01.1980']);
  // Новую негодную связь сервер по-прежнему не принимает; годная пара в новом элементе — принимается.
  await assert.rejects(api.setItemView({ id, itemId: bday, view: { parentId: phone } }), /BAD_PARENT/);
  await assert.rejects(api.updateItem({ id, item: { ...await item(bday), parentId: phone } }), /BAD_PARENT/);
  const added = await api.addItem({ id, item: { type: 'attribute', key: 'bdays', label: 'b', value: '04.01.1980', parentId: name } as never });
  assert.ok(added.items.some((i) => i.type === 'attribute' && i.value === '04.01.1980' && i.parentId === name));
});

test('41: NUL and lone surrogates do not reach jsonb', () => {
  const back = (v: unknown) => JSON.parse(json(v)) as unknown;
  assert.deepEqual(back({ a: 'x\0y', 'k\0': ['\ud83d', '😀', '\udc00z'] }), { a: 'xy', k: ['\ufffd', '😀', '\ufffdz'] });
  // Текст с обратной чертой — не NUL.
  for (const s of ['\\u0000', '\\\\u0000\\', '\\ud83d "q" \n', 'обычный']) assert.equal(back(s), s);
  assert.equal(back('\\\0'), '\\');
  assert.equal(json(undefined), 'null');
});

test('41: a finished search never stays running when its result cannot be saved', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const setup = (fails: number, rowCount = 1) => {
    const log: string[] = [];
    const db = {
      release() {},
      query: async (sql: string, params: unknown[]) => {
        if (/SET snapshot=\$4/.test(sql)) {
          log.push('finish');
          assert.equal(typeof params[3], 'string');
          if (fails-- > 0) throw new Error('no connection');
          return { rowCount };
        }
        if (/'cancelled'/.test(sql)) log.push('interrupt');
        return { rowCount: 1, rows: [] };
      },
    };
    const job = { id: newId(), userId: newId(), state: 'running', startedAt: new Date().toISOString() } as { id: string; userId: string; state: string; startedAt: string; onFinish?: () => void };
    const jobs = new Map([[job.id, job]]);
    const view = () => ({ id: job.id, state: job.state, startedAt: job.startedAt });
    return { log, job, jobs, run: () => new TransientSearches(db as never, [1, 1]).track('email', jobs, job, view, view) };
  };
  const retried = setup(2);
  await retried.run();
  retried.job.state = 'done';
  retried.job.onFinish!();
  await until(() => !retried.jobs.size);
  assert.deepEqual(retried.log, ['finish', 'finish', 'finish']);

  const lost = setup(100);
  await lost.run();
  lost.job.state = 'done';
  lost.job.onFinish!();
  await until(() => lost.log.includes('interrupt'));
  assert.deepEqual(lost.log, ['finish', 'finish', 'finish', 'interrupt']);

  // Строка вытеснена новыми поисками: задание остаётся в памяти, повторять нечего.
  const evicted = setup(0, 0);
  await evicted.run();
  evicted.job.state = 'done';
  evicted.job.onFinish!();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual([evicted.log, evicted.jobs.size], [['finish'], 1]);
});

test('43: a refusal of the Play Games API is an error, not a hidden profile', async (t) => {
  let status = 200;
  let dropped = 0;
  const body = () => (status === 200 ? { displayPlayer: { displayName: 'A' } } : { error: { code: status, message: 'no' } });
  t.mock.method(globalThis, 'fetch', (async () => new Response(JSON.stringify(body()), { status })) as never);
  const session = { oauth: async () => 'token', dropOauth: () => { dropped++; } } as unknown as GoogleSession;
  const ask = () => gamesApi(session, { signal: new AbortController().signal, timeoutMs: 1000 }, 'id');
  assert.deepEqual(await ask(), body());
  status = 404;
  assert.deepEqual(await ask(), {});
  for (const [s, code] of [[403, 'HTTP'], [429, 'BLOCKED'], [500, 'HTTP'], [401, 'AUTH']] as const) {
    status = s;
    await assert.rejects(ask(), (e: { code?: string }) => e.code === code, String(s));
  }
  // Токен приложения запрашивается заново только на 401.
  assert.equal(dropped, 1);
});

test('45: a domain that takes mail over IPv6 only is not «without mail servers»', async (t) => {
  const dns = { exists: true, nullMx: false, mx: [], a: [], aaaa: ['2001:db8::1'], failed: [] };
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.write('220 hi\r\n');
    s.on('data', (x) => { s.write(/^RCPT TO:<a@/.test(String(x)) ? '250 ok\r\n' : /^RCPT/.test(String(x)) ? '550 5.1.1 no\r\n' : '250 ok\r\n'); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const hosts: string[] = [];
  const check = (x: object) => checkMailbox('a@example.org', 'example.org', x as never, {
    helo: 'h', from: 'f@example.org', timeoutMs: 1000, port: (server.address() as net.AddressInfo).port, signal: new AbortController().signal, log: () => {},
    resolve: async (h: string) => { hosts.push(h); return ['127.0.0.1']; },
  } as never);
  assert.equal((await check(dns)).verdict, 'exists');
  assert.deepEqual(hosts, ['example.org']);
  assert.deepEqual([(await check({ ...dns, aaaa: [] })).reason, mailHostsUnknown({ ...dns, aaaa: [], failed: ['AAAA'] } as never), mailHostsUnknown(dns as never)], ['no-mx', true, false]);
});

test('56: a bare address keeps its trailing underscores', () => {
  assert.equal(bareUrl('https://t.me/ivan_ и'), 'https://t.me/ivan_');
  assert.equal(bareUrl('https://t.me/ivan__).'), 'https://t.me/ivan__');
  for (const s of ['https://t.me/ivan', 'https://t.me/iv_an x', 'http://a.b/c\\_', 'x https://t.me/ivan_', 'https://a.b/c_*d']) assert.equal(bareUrl(s), null, s);

  const manager = new MarkdownManager({ extensions: [StarterKit] });
  manager.instance.use({ tokenizer: BARE_URL_TOKENIZER });
  const links = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(links) : v && typeof v === 'object'
    ? [...((v as { type?: string }).type === 'link' ? [(v as { attrs: { href: string } }).attrs.href] : []), ...Object.values(v).flatMap(links)] : []);
  for (const [md, href] of [
    ['Ник: https://t.me/ivan_', 'https://t.me/ivan_'],
    ['(https://t.me/ivan_), дальше', 'https://t.me/ivan_'],
    ['**https://t.me/ivan_**', 'https://t.me/ivan_'],
    ['_см. https://t.me/ivan_', 'https://t.me/ivan'],
    ['[https://t.me/ivan_](https://t.me/petr)', 'https://t.me/petr'],
    ['https://example.com/a_b', 'https://example.com/a_b'],
  ] as const) {
    const doc = manager.parse(md);
    assert.deepEqual(links(doc), [href], md);
    // Записанное редактором разбирается в то же самое.
    assert.deepEqual(links(manager.parse(manager.serialize(doc))), [href], md);
  }
  const pdf = JSON.stringify(markdownToPdf('Ник: https://t.me/ivan_ и', { destination: () => null, image: () => null }));
  assert.ok(pdf.includes('"link":"https://t.me/ivan_"'), pdf);
});

test('38: PostgreSQL — a snapshot lives while some dossier uses it', {
  skip: process.env.FT_TEST_PG_BIN ? false : 'Set FT_TEST_PG_BIN for PostgreSQL integration',
}, async (t) => {
  const { pool, close } = await cluster(process.env.FT_TEST_PG_BIN!);
  t.after(close);
  const [users, searches, dossiers] = [new PgUsers(pool), new PgSearches(pool), new PgDossiers(pool)];
  const owner = (await users.upsertByTgId({ tgId: '80000038', displayName: 'Tester', username: null })).id;
  const search = async () => (await searches.create({
    userId: owner, section: 'attr', kind: 'phone', query: '1', deep: false, params: {}, state: 'done', error: null, candidates: null,
    result: { a: 1 }, startedAt: new Date().toISOString(), gatewayJobId: null, gatewayService: 'ruleaks',
  } as never)).id;
  const dossier = async (...ids: string[]) => {
    const d = await dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
    return dossiers.addItems(d.id, ids.map((searchId, position) => ({
      id: newId(), type: 'snapshot', searchId, section: 'attr', kind: 'phone', query: '1', deep: false, summary: '', position, createdAt: new Date().toISOString(),
    })) as never, owner);
  };
  const state = async (id: string) => {
    const r = (await pool.query<{ pinned: boolean; hidden: boolean }>('SELECT pinned, hidden_at IS NOT NULL AS hidden FROM search_jobs WHERE id = $1', [id])).rows[0];
    return r ? `${r.pinned ? 'pinned' : 'free'}${r.hidden ? ' hidden' : ''}` : 'gone';
  };
  const [a, b] = [await search(), await search()];
  assert.ok(isUuid(a));
  const first = await dossier(a, b);
  const second = await dossier(a);
  await dossiers.removeItem(first.id, first.items.find((i) => i.type === 'snapshot' && i.searchId === b)!.id);
  assert.deepEqual([await state(a), await state(b)], ['pinned', 'free']);
  assert.equal(await searches.clear(owner, 'attr'), 2);
  assert.deepEqual([await state(a), await state(b)], ['pinned hidden', 'gone']);
  await dossiers.remove(first.id);
  assert.equal(await state(a), 'pinned hidden');
  await dossiers.remove(second.id);
  assert.equal(await state(a), 'gone');
  // Осталось с прежних версий: досье удалено, а снимок закреплён — уходит при очистке истории.
  const c = await search();
  const third = await dossier(c);
  await pool.query('UPDATE dossiers SET deleted_at = now() WHERE id = $1', [third.id]);
  assert.equal(await searches.clear(owner, 'attr'), 1);
  assert.equal(await state(c), 'gone');
});
