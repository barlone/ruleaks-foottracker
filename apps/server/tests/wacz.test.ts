import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import { newId, parsePublicDriveLink } from '@ft/shared';
import { demoWacz } from '../src/adapters/memory/archiver.ts';
import { DriveLinkError, downloadPublicDrive, openPublicDrive, setPublicDriveBase } from '../src/archive/driveLink.ts';
import { initArchiveStore, stopArchiveStore } from '../src/archive/store.ts';
import { WaczRefused, inspectWacz } from '../src/archive/wacz.ts';
import type { Deps } from '../src/ports.ts';

// Подключение готового WACZ к ссылке досье: проверка файла, загрузка в квоту, ссылка Google Диска (свой сервер вместо Google).

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { attachUploadedWacz, driveLinkAttachJob, startDriveLinkAttach } = await import('../src/archive/attach.ts');

function memory(t: TestContext) {
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' }, gateway: {},
  } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  return d;
}

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ft-wacz-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function zip(entries: Array<[string, string]>, level = 6): Promise<Buffer> {
  const w = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, body] of entries) await w.add(name, name.endsWith('.json') ? new TextReader(body) : new Uint8ArrayReader(Buffer.from(body)), { level });
  return Buffer.from(await w.close());
}

/** Ссылка досье с адресом url у владельца owner. */
async function linkDossier(d: Deps, url: string) {
  const owner = (await d.users.upsertByTgId({ tgId: String(Math.floor(Math.random() * 1e9)), username: null, displayName: 'Владелец' })).id;
  const made = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const itemId = newId();
  await d.dossiers.addItems(made.id, [
    { id: itemId, type: 'link', url, title: 'страница', kind: 'web', position: 0, createdAt: new Date().toISOString() },
  ] as never, owner);
  return { owner, dossierId: made.id, itemId };
}

const recordsOf = async (d: Deps, dossierId: string, itemId: string) => {
  const item = (await d.dossiers.get(dossierId))!.items.find((i) => i.id === itemId);
  return item?.type === 'link' ? item.archives ?? [] : [];
};

test('wacz: настоящий WACZ проходит, сжатый datapackage читается, прочее — отказ', async (t) => {
  const dir = await tempDir(t);
  const good = join(dir, 'good.wacz');
  await writeFile(good, await demoWacz('https://example.com/a'));
  const info = await inspectWacz(good);
  assert.equal(info.mainUrl, 'https://example.com/a');
  assert.equal(info.warcs, 1);
  assert.ok(info.capturedAt);

  // datapackage.json сжат (deflate) — как у ArchiveWeb.page.
  const deflated = join(dir, 'deflated.wacz');
  await writeFile(deflated, await zip([
    ['archive/data.warc', 'WARC/1.1\r\n'],
    ['datapackage.json', JSON.stringify({ mainPageURL: 'javascript:alert(1)', created: '2025-03-01T10:00:00Z', pad: 'x'.repeat(5000) })],
  ]));
  const dInfo = await inspectWacz(deflated);
  assert.equal(dInfo.mainUrl, null, 'не http(s) — не адрес страницы');
  assert.equal(dInfo.capturedAt, '2025-03-01T10:00:00.000Z');

  const cases: Array<[string, Buffer]> = [
    ['не ZIP', Buffer.from('%PDF-1.7 какой-то файл')],
    ['пустой', Buffer.alloc(0)],
    ['без datapackage', await zip([['archive/data.warc', 'x']])],
    ['без WARC', await zip([['datapackage.json', '{}']])],
    ['битый datapackage', await zip([['archive/a.warc.gz', 'x'], ['datapackage.json', '{не json']])],
    ['обрезанный', (await demoWacz('https://example.com/')).subarray(0, 300)],
  ];
  for (const [name, body] of cases) {
    const p = join(dir, `${name}.bin`);
    await writeFile(p, body);
    await assert.rejects(inspectWacz(p), WaczRefused, name);
  }
});

test('wacz: ссылки Google Диска — только файлы', () => {
  const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  for (const link of [
    `https://drive.google.com/file/d/${id}/view?usp=sharing`,
    `drive.google.com/file/d/${id}/view`,
    `https://drive.google.com/file/u/1/d/${id}/view`,
    `https://drive.google.com/open?id=${id}`,
    `https://drive.google.com/uc?id=${id}&export=download`,
    `https://drive.usercontent.google.com/download?id=${id}&export=download`,
  ]) assert.deepEqual(parsePublicDriveLink(link), { id, resourceKey: null }, link);
  assert.deepEqual(parsePublicDriveLink(`https://drive.google.com/file/d/${id}/view?resourcekey=0-abc_DEF`), { id, resourceKey: '0-abc_DEF' });
  for (const bad of [
    `https://drive.google.com/drive/folders/${id}`,
    `https://docs.google.com/document/d/${id}/edit`,
    `https://drive.google.com.evil.example/file/d/${id}/view`,
    `https://example.com/file/d/${id}/view`,
    id,
    'просто текст',
  ]) assert.equal(parsePublicDriveLink(bad), null, bad);
});

/** Свой «Google»: /download?id=… с Range и без, закрытый файл, страница вместо файла, переадресации. */
async function fakeDrive(t: TestContext, file: Buffer) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const id = u.searchParams.get('id');
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (u.pathname !== '/download') return res.writeHead(404).end();
    if (id === 'private12345') return res.writeHead(302, { Location: 'https://accounts.google.com/ServiceLogin?continue=x' }).end();
    if (id === 'htmlpage1234') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<html>Вход</html>');
    if (id === 'redirect1234') return res.writeHead(303, { Location: '/download?id=good12345678' }).end();
    if (id === 'evilhop12345') return res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' }).end();
    if (id === 'gone12345678') return res.writeHead(404).end();
    if (id !== 'good12345678' && id !== 'norange12345') return res.writeHead(404).end();
    if (range && id === 'good12345678') {
      const [s, e] = [Number(range[1]), Math.min(Number(range[2]), file.length - 1)];
      return res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${s}-${e}/${file.length}`, 'Content-Length': e - s + 1 })
        .end(file.subarray(s, e + 1));
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.length }).end(file);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  setPublicDriveBase(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}

const ref = (id: string) => ({ id, resourceKey: null });

test('wacz: файл по ссылке Диска — скачивание, части, отказы', async (t) => {
  const file = await demoWacz('https://example.com/drive');
  await fakeDrive(t, file);
  const dir = await tempDir(t);
  const sha = createHash('sha256').update(file).digest('hex');

  const got = await downloadPublicDrive(ref('good12345678'), join(dir, 'a'), 1 << 20, new AbortController().signal, () => {});
  assert.deepEqual(got, { size: file.length, sha256: sha });
  const viaHop = await downloadPublicDrive(ref('redirect1234'), join(dir, 'b'), 1 << 20, new AbortController().signal, () => {});
  assert.equal(viaHop.sha256, sha);
  await assert.rejects(downloadPublicDrive(ref('good12345678'), join(dir, 'c'), 100, new AbortController().signal, () => {}), { message: 'DRIVE_LINK_TOO_LARGE' });

  for (const [id, code] of [['private12345', 'NOT_PUBLIC'], ['htmlpage1234', 'NOT_PUBLIC'], ['gone12345678', 'NOT_PUBLIC'], ['evilhop12345', 'FAILED']] as const) {
    await assert.rejects(downloadPublicDrive(ref(id), join(dir, id), 1 << 20, new AbortController().signal, () => {}), (e) => e instanceof DriveLinkError && e.code === code, id);
  }

  // Часть файла: сервер с Range (206) и без него (200 — нужная часть вырезается).
  const part = file.subarray(10, 60).toString('latin1');
  for (const id of ['good12345678', 'norange12345']) {
    const body = await openPublicDrive(ref(id), file.length, { start: 10, end: 59 });
    const chunks: Buffer[] = [];
    for await (const c of body as Readable) chunks.push(c as Buffer);
    assert.equal(Buffer.concat(chunks).toString('latin1'), part, id);
  }
  // Файл подменили — размер не тот, что записан.
  await assert.rejects(openPublicDrive(ref('good12345678'), file.length + 1), { message: 'DRIVE_LINK_CHANGED' });
});

test('wacz: подключение по ссылке Диска пишет запись без файлов на сервере', async (t) => {
  const file = await demoWacz('https://example.com/page');
  await fakeDrive(t, file);
  const d = memory(t);
  const { owner, dossierId, itemId } = await linkDossier(d, 'https://example.com/page');
  const started = await startDriveLinkAttach(d, owner, { dossierId, itemId }, ref('good12345678'));
  let view = driveLinkAttachJob(owner, started.id);
  for (let i = 0; i < 100 && view?.state === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    view = driveLinkAttachJob(owner, started.id);
  }
  assert.equal(view?.state, 'done', view?.error ?? '');
  assert.equal(driveLinkAttachJob(newId(), started.id), null, 'чужому состояние не видно');
  const [rec] = await recordsOf(d, dossierId, itemId);
  assert.equal(rec!.storage, 'drive-link');
  assert.equal(rec!.origin, 'drive-link');
  assert.equal(rec!.pageUrl, 'https://example.com/page');
  assert.deepEqual(
    { id: rec!.files[0]!.publicDriveId, size: rec!.files[0]!.size, sha: rec!.files[0]!.sha256, store: rec!.files[0]!.storeId },
    { id: 'good12345678', size: file.length, sha: createHash('sha256').update(file).digest('hex'), store: undefined },
  );

  // Не WACZ по ссылке — отказ, записи нет.
  const other = await linkDossier(d, 'https://example.com/x');
  await fakeDrive(t, Buffer.from('не архив'));
  const bad = await startDriveLinkAttach(d, other.owner, { dossierId: other.dossierId, itemId: other.itemId }, ref('good12345678'));
  let badView = driveLinkAttachJob(other.owner, bad.id);
  for (let i = 0; i < 100 && badView?.state === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    badView = driveLinkAttachJob(other.owner, bad.id);
  }
  assert.deepEqual([badView?.state, badView?.error], ['failed', 'WACZ_NOT_WACZ']);
  assert.deepEqual(await recordsOf(d, other.dossierId, other.itemId), []);

  // Не редактор — отказ сразу.
  await assert.rejects(startDriveLinkAttach(d, other.owner, { dossierId, itemId }, ref('good12345678')), { message: 'NOT_FOUND' });
});

test('wacz: загрузка с компьютера — в квоту, не WACZ и превышение квоты не оставляют файлов', async (t) => {
  const d = memory(t);
  const root = await tempDir(t);
  await initArchiveStore(d, root, () => {});
  t.after(() => stopArchiveStore());
  const { owner, dossierId, itemId } = await linkDossier(d, 'https://example.com/up');
  const file = await demoWacz('https://example.com/up/');
  await d.archiveStore.setQuota([owner], file.length + 10, owner);
  const signal = new AbortController().signal;
  const notWacz = Buffer.from('PK не тот');

  await assert.rejects(attachUploadedWacz(d, owner, { dossierId, itemId }, Readable.from([notWacz]), notWacz.length, signal), WaczRefused);
  assert.deepEqual([await readdir(join(root, owner)).catch(() => []), (await d.archiveStore.usage(owner)).used], [[], 0]);

  const archiveId = await attachUploadedWacz(d, owner, { dossierId, itemId }, Readable.from([file]), file.length, signal);
  const [rec] = await recordsOf(d, dossierId, itemId);
  assert.equal(rec!.id, archiveId);
  assert.deepEqual([rec!.storage, rec!.origin, rec!.pageUrl, rec!.url], ['server', 'upload', 'https://example.com/up/', 'https://example.com/up']);
  assert.deepEqual(await readdir(join(root, owner)), [`${rec!.files[0]!.storeId}.wacz`]);
  assert.equal((await d.archiveStore.usage(owner)).used, file.length);

  // Второй не помещается в квоту.
  await assert.rejects(attachUploadedWacz(d, owner, { dossierId, itemId }, Readable.from([file]), file.length, signal), { message: 'STORE_QUOTA' });
  assert.equal((await readdir(join(root, owner))).length, 1);
});
