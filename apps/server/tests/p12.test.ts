import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { PgUploads } from '../src/adapters/postgres/uploads.ts';
import { PgUsers } from '../src/adapters/postgres/users.ts';
import { parseDuckHtml } from '../src/email/web.ts';
import { pickAttr } from '../src/export/attrPick.ts';
import { exportDossier } from '../src/export/build.ts';
import { applyPackage, previewPackage } from '../src/export/import.ts';
import { readPackage, stripNul } from '../src/export/read.ts';
import { publicCalendar } from '../src/google/calendar.ts';
import { spiderDal } from '../src/google/dal.ts';
import { reverseGeocode } from '../src/google/geolocate.ts';
import { isTgGroupId, parseTgUser } from '@ft/shared';
import { HttpScanStore } from '../src/adapters/http/scanstore.ts';
import { clean, markdownToPdf } from '../src/pdf/markdown.ts';
import { listXlsx } from '../src/xlsx/listBook.ts';
import type { Deps } from '../src/ports.ts';
import { cluster } from './cluster.ts';

// Исправления четвёртого аудита, четвёртая часть (находки 39–72, вторая и третья группы).

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { appendChunk, getUpload, IDLE_MS } = await import('../src/export/uploads.ts');

const ctx = { timeoutMs: 50, signal: new AbortController().signal };
const code = (c: string) => (e: { code?: string }) => e.code === c;
const fakeFetch = (t: { after(f: () => void): void }, fn: (url: string, init: RequestInit) => Promise<Response>) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = fn as never;
};

test('39: NUL is removed from the parsed file, keys included', () => {
  const v = stripNul({ a: 'x\0y', 'k\0': ['\0', { b: '\0z' }], n: 1, z: null });
  assert.deepEqual(v, { a: 'xy', n: 1, z: null, k: ['', { b: 'z' }] });
  assert.equal(stripNul('\0a'), 'a');
});

test('39: a file with NUL and an unreadable search date is imported', async () => {
  const d = { ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null } as unknown as Deps;
  const [from, to] = await Promise.all(['391', '392'].map(async (tgId) => (await d.users.upsertByTgId({ tgId, displayName: tgId })).id));
  const { id } = await d.dossiers.create({ ownerId: from!, kind: 'person', title: 'Иван\0', summaryMd: 'a\0b' });
  const file = await exportDossier(d, from!, (await d.dossiers.get(id))!, { id, author: '', note: '', password: '', options: { editable: true } } as never);
  const pkg = await readPackage(Buffer.from(file.data, 'base64'), '');
  assert.deepEqual([pkg.dossiers[0]!.title, pkg.dossiers[0]!.summaryMd], ['Иван', 'ab']);
  pkg.searches.push({ key: 's1', section: 'attr', kind: 'phone', query: '1', deep: false, params: {}, state: 'done', error: null, candidates: null, result: {}, startedAt: '31 февраля' });
  const started: string[] = [];
  const save = d.searches.importSnapshot;
  d.searches.importSnapshot = function (u, job) { started.push(job.startedAt); return save.call(this, u, job); };
  await applyPackage(d, to!, pkg, await previewPackage(d, to!, pkg));
  assert.ok(Math.abs(Date.parse(started[0]!) - Date.now()) < 60_000);
});

test('40: an abandoned upload gives way, a fresh one does not', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const chunk = () => Buffer.alloc(60 * 1024 * 1024);
  const a = appendChunk('40a', undefined, chunk());
  const b = appendChunk('40b', undefined, chunk());
  assert.throws(() => appendChunk('40c', undefined, chunk()), code('IMPORT_BUSY'));
  t.mock.timers.tick(IDLE_MS / 2);
  getUpload('40b', b);
  t.mock.timers.tick(IDLE_MS / 2 + 1);
  const c = appendChunk('40c', undefined, chunk());
  assert.throws(() => getUpload('40a', a), code('UPLOAD_EXPIRED'));
  assert.ok(getUpload('40b', b) && getUpload('40c', c));
});

test('40: PostgreSQL uploads give way in the same order', { skip: !process.env.FT_TEST_PG_BIN }, async (t) => {
  const { pool, close } = await cluster(process.env.FT_TEST_PG_BIN!);
  t.after(close);
  const users = new PgUsers(pool);
  const [a, b, c] = await Promise.all(['401', '402', '403'].map(async (tgId) => (await users.upsertByTgId({ tgId, displayName: tgId })).id));
  const up = new PgUploads(pool);
  const chunk = Buffer.alloc(60 * 1024 * 1024);
  const first = await up.append(a!, undefined, chunk);
  await up.append(b!, undefined, chunk);
  await assert.rejects(up.append(c!, undefined, chunk), code('IMPORT_BUSY'));
  await pool.query("UPDATE import_uploads SET expires_at = expires_at - interval '6 minutes' WHERE id = $1", [first]);
  await up.append(c!, undefined, chunk);
  const left = await pool.query<{ user_id: string }>('SELECT user_id FROM import_uploads');
  assert.deepEqual(left.rows.map((r) => r.user_id).sort(), [b, c].sort());
});

test('42: neither the geocoder nor a closed calendar blames the service account', async (t) => {
  fakeFetch(t, async () => new Response('', { status: 429 }));
  await assert.rejects(reverseGeocode('http://geo.test', 1, 2, ctx), code('GEOCODER'));
  const session = { webApi: async () => new Response('{"error":{"code":403,"message":"Forbidden"}}', { status: 403 }) };
  await assert.rejects(publicCalendar(session as never, 'a@example.org', null, ctx), code('HTTP'));
});

test('44: one silent asset does not sink the crawl; total silence is an error', async (t) => {
  let dead = (url: string) => url.includes('s1.example');
  fakeFetch(t, async (url) => {
    const u = decodeURIComponent(String(url));
    if (dead(u)) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    if (u.includes('//www.example.org')) {
      return new Response(JSON.stringify({ statements: [1, 2].map((i) => ({ target: { web: { site: `https://s${i}.example.` } } })) }));
    }
    return new Response('{}');
  });
  const run = () => spiderDal({ kind: 'site', host: 'www.example.org', http: false } as never, 'q', ctx, () => {});
  const r = await run();
  assert.deepEqual([r.found, r.scanned, r.failed, r.sites.length], [true, 3, 1, 3]);
  dead = () => true;
  await assert.rejects(run(), code('TIMEOUT'));
});

test('46: an impossible character code does not fail the web part', () => {
  const html = '<a class="result__a" href="https://example.org/">a&#x110000;&#99999999999;&#xD800;&#1041;</a>';
  assert.deepEqual(parseDuckHtml(html, 'x').map((h) => h.title), ['a\ufffd\ufffd\ufffdБ']);
});

test('50: external pictures are named in the report', async () => {
  const md = JSON.stringify(markdownToPdf('![кот](https://example.org/a.png)\n\nтекст ![](https://example.org/b.png)', { destination: () => null, image: () => null }));
  for (const s of ['[кот]', 'https://example.org/a.png', '[изображение по ссылке]', 'https://example.org/b.png']) assert.ok(md.includes(s), s);
});

test('67: the file header counts the marked values the filter left', () => {
  const job = { deep: false, result: { job: { leaks: [] } } };
  const only = ['phones:+7:1', 'emails:a@b', 'emails:c@d'];
  assert.match(pickAttr(job as never, { only, fields: ['emails'] } as never).scope, /\(2\)/);
  assert.match(pickAttr(job as never, { only } as never).scope, /\(3\)/);
});

test('48: a slow image is read to the end, a silent store is cut off', async (t) => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    let n = 0;
    const timer = setInterval(() => {
      if (n++ < 6) res.write('x');
      else if (!req.url!.endsWith('silent')) res.end();
    }, 60);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const store = new HttpScanStore({ enabled: true, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 't', timeoutMs: 250 });
  const read = async (id: string) => {
    const img = await store.image(id, {});
    assert.equal(img.status, 'ok');
    return new Response((img as { body: ReadableStream }).body).text();
  };
  assert.equal(await read('slow'), 'xxxxxx');
  await assert.rejects(read('silent'), { name: 'TimeoutError' });
});

test('49: signs that Roboto has stay in the PDF, emoji go', () => {
  assert.equal(clean('Ромашка\u2122 \u00a9 2020 \u00ae\ufe0f\u203c \u{1F600}\u260e'), 'Ромашка\u2122 \u00a9 2020 \u00ae\u203c ');
});

test('51: a big list gives way to other requests while it is written', async () => {
  const columns = ['names', 'phones', 'bdays', 'flag'].map((type, i) => ({ id: `c${i}`, title: '', type }));
  const rows = Array.from({ length: 30_000 }, (_, i) => ({ id: `r${i}`, cells: { c0: `Иванов Иван ${i}`, c1: `7900${i}`, c2: '01.02.1980', c3: '1' } }));
  let turns = 0;
  let on = true;
  const tick = () => { turns++; if (on) setImmediate(tick); };
  setImmediate(tick);
  const book = await listXlsx({ title: 'Т', columns, rows, tags: [], descriptionMd: '', updatedAt: new Date().toISOString() } as never, { timeZone: 'UTC' });
  on = false;
  assert.ok(turns >= 5, `перерывов: ${turns}`);
  const { ZipReader, Uint8ArrayReader, TextWriter } = await import('@zip.js/zip.js');
  const entries = await new ZipReader(new Uint8ArrayReader(Buffer.from(book.data, 'base64'))).getEntries();
  const sheet = await (entries.find((e) => e.filename === 'xl/worksheets/sheet1.xml') as { getData(w: unknown): Promise<string> }).getData(new TextWriter());
  assert.equal(sheet.match(/<row /g)!.length, rows.length + 1);
  assert.match(sheet, /<row r="30001"><c r="A30001"[^>]*><is><t xml:space="preserve">Иванов Иван 29999<\/t>/);
  assert.match(sheet, /<\/row><\/sheetData><autoFilter ref="A1:D30001"\/><\/worksheet>$/);
});

test('68: a group ID is not searched as a user', () => {
  for (const v of ['-1001234567890', ' -123456 ', '\u2212100 1234567890']) assert.deepEqual([parseTgUser(v), isTgGroupId(v)], [null, true]);
  assert.deepEqual(parseTgUser('123-456-789'), { kind: 'tgid', value: '123456789' });
  assert.deepEqual(parseTgUser('+7 916 123-45-67'), { kind: 'phone', value: '79161234567' });
  assert.equal(isTgGroupId('ivan-1'), false);
});
