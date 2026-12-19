import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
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
import { WaczRefused, inspectWacz, rangeSource, readWaczMeta, readWaczMetaFile, verifyWaczResources } from '../src/archive/wacz.ts';
import { startWaczVerify, waczVerifyJob } from '../src/archive/verify.ts';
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

/** WACZ, подписанный как в ArchiveWeb.page: ECDSA P-384, SHA-256 по строке «sha256:<hex datapackage.json>», подпись r‖s. */
async function signedWacz(opts: { tamper?: boolean; badSig?: boolean } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
  const pages = [
    JSON.stringify({ format: 'json-pages-1.0', id: 'pages', title: 'All Pages' }),
    JSON.stringify({ url: 'https://example.com/a', title: 'Страница А', ts: '2026-12-17T08:56:03Z', text: 'длинный текст' }),
    JSON.stringify({ url: 'https://example.com/b', ts: '2026-12-17T08:57:00Z' }),
  ].join('\n') + '\n';
  const dp = JSON.stringify({
    profile: 'data-package', title: 'My Archiving Session', software: 'Webrecorder ArchiveWeb.page 0.17.3', wacz_version: '1.1.1',
    created: '2026-12-17T08:56:03.780Z', modified: '2026-12-19T09:12:12.938Z', note: 'своё поле',
    resources: [
      { name: 'pages.jsonl', path: 'pages/pages.jsonl', hash: 'sha256:00', bytes: Buffer.byteLength(pages) },
      { name: 'data.warc.gz', path: 'archive/data.warc.gz', hash: 'sha256:11', bytes: 999 },
      { name: 'index.cdx', path: 'indexes/index.cdx', hash: 'sha256:22', bytes: 1 },
    ],
  }, null, 2);
  const hash = `sha256:${createHash('sha256').update(dp).digest('hex')}`;
  const signature = sign('sha256', Buffer.from(opts.badSig ? `${hash}x` : hash), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  const digest = JSON.stringify({
    path: 'datapackage.json', hash,
    signedData: { hash, signature, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), created: '2026-12-17T08:56:03.780Z', software: 'ArchiveWeb.page' },
  });
  return zip([
    ['pages/pages.jsonl', pages],
    ['archive/data.warc.gz', 'x'.repeat(999)],
    ['datapackage.json', opts.tamper ? dp.replace('My Archiving Session', 'Подменено') : dp],
    ['datapackage-digest.json', digest],
  ]);
}

test('wacz: сведения — поля datapackage, подпись, файлы, страницы', async (t) => {
  const dir = await tempDir(t);
  const path = join(dir, 'signed.wacz');
  await writeFile(path, await signedWacz());
  const m = await readWaczMetaFile(path);
  assert.deepEqual([m.title, m.software, m.waczVersion, m.created, m.modified], [
    'My Archiving Session', 'Webrecorder ArchiveWeb.page 0.17.3', '1.1.1', '2026-12-17T08:56:03.780Z', '2026-12-19T09:12:12.938Z',
  ]);
  assert.deepEqual(m.extra, [{ key: 'note', value: 'своё поле' }]);
  assert.deepEqual(m.resources.map((r) => [r.path, r.check]), [['pages/pages.jsonl', 'ok'], ['archive/data.warc.gz', 'ok'], ['indexes/index.cdx', 'missing']]);
  assert.equal(m.digest?.hashOk, true);
  assert.equal(m.digest?.signed?.valid, true);
  assert.match(m.digest?.signed?.keyFingerprint ?? '', /^[0-9a-f]{64}$/);
  assert.deepEqual(m.pages, { total: 2, list: [
    { url: 'https://example.com/a', title: 'Страница А', ts: '2026-12-17T08:56:03.000Z' },
    { url: 'https://example.com/b', title: null, ts: '2026-12-17T08:57:00.000Z' },
  ] });
  assert.match(m.raw.datapackage, /"title": "My Archiving Session"/);
  // Без mainPageURL / mainPageDate (ArchiveWeb.page) адрес и время снимка — первой страницы, а не created сессии.
  assert.deepEqual(await inspectWacz(path), { mainUrl: 'https://example.com/a', capturedAt: '2026-12-17T08:56:03.000Z', warcs: 1 });
  assert.ok(m.raw.digest);

  // Тот же файл кусками через Range — как с Google Диска.
  let reads = 0;
  const viaRange = await readWaczMeta(rangeSource(m.size, async (r) => {
    reads++;
    return createReadStream(path, r);
  }));
  assert.deepEqual(viaRange, m);
  assert.ok(reads <= 8, `запросов: ${reads}`);

  // datapackage изменён после подписи; подпись не сходится; без подписи.
  const tampered = join(dir, 'tampered.wacz');
  await writeFile(tampered, await signedWacz({ tamper: true }));
  assert.equal((await readWaczMetaFile(tampered)).digest?.hashOk, false);
  const badSig = join(dir, 'bad-sig.wacz');
  await writeFile(badSig, await signedWacz({ badSig: true }));
  const bad = await readWaczMetaFile(badSig);
  assert.deepEqual([bad.digest?.hashOk, bad.digest?.signed?.valid], [true, false]);
  const plain = join(dir, 'plain.wacz');
  await writeFile(plain, await demoWacz('https://example.com/p'));
  const pm = await readWaczMetaFile(plain);
  assert.deepEqual([pm.digest, pm.mainPageUrl, pm.pages?.total], [null, 'https://example.com/p', 1]);
});

test('wacz: проверка sha256 файлов — совпал, подменён, нет файла, хеш не записан; сжатые и несжатые', async (t) => {
  const dir = await tempDir(t);
  const sha = (x: string) => `sha256:${createHash('sha256').update(x).digest('hex')}`;
  const warc = 'WARC/1.1\r\n'.repeat(5000);
  const pages = '{"format":"json-pages-1.0"}\n{"url":"https://example.com/"}\n';
  const dp = (warcHash: string) => JSON.stringify({
    profile: 'data-package', wacz_version: '1.1.1', resources: [
      { path: 'archive/data.warc.gz', hash: warcHash, bytes: warc.length },
      { path: 'pages/pages.jsonl', hash: sha(pages), bytes: pages.length },
      { path: 'indexes/index.cdx', hash: sha('нет'), bytes: 3 },
      { path: 'extra.txt', bytes: 2 },
    ],
  });
  const source = (path: string, size: number) => rangeSource(size, async (r) => createReadStream(path, r));
  for (const level of [0, 6]) {
    const good = join(dir, `good-${level}.wacz`);
    const body = await zip([['archive/data.warc.gz', warc], ['pages/pages.jsonl', pages], ['extra.txt', 'ok'], ['datapackage.json', dp(sha(warc))]], level);
    await writeFile(good, body);
    let total = 0;
    let read = 0;
    const files = await verifyWaczResources(source(good, body.length), new AbortController().signal, (n) => { total = n; }, (n) => { read += n; });
    assert.deepEqual(files.map((f) => f.result), ['ok', 'ok', 'missing', 'skipped'], `level ${level}`);
    assert.equal(read, total);
    assert.ok(total > 0);

    // Содержимое WARC подменено (тот же размер), а datapackage.json — прежний.
    const bad = join(dir, `bad-${level}.wacz`);
    const badBody = await zip([['archive/data.warc.gz', warc.replace('WARC/1.1', 'WARC/9.9')], ['pages/pages.jsonl', pages], ['extra.txt', 'ok'], ['datapackage.json', dp(sha(warc))]], level);
    await writeFile(bad, badBody);
    const badFiles = await verifyWaczResources(source(bad, badBody.length), new AbortController().signal, () => {}, () => {});
    assert.deepEqual(badFiles.map((f) => f.result), ['bad', 'ok', 'missing', 'skipped'], `level ${level}`);
  }

  // Задание: ход, ответ только начавшему, повтор — сразу из готового.
  const path = join(dir, 'good-6.wacz');
  const { size } = await stat(path);
  const file = { size, sha256: 'x'.repeat(64), open: async (r?: { start: number; end: number }) => createReadStream(path, r) };
  const first = startWaczVerify('u1', 'arch-1', file);
  assert.equal(first.state, 'running');
  let v = first;
  for (let i = 0; i < 100 && v.state === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    v = waczVerifyJob('u1', first.id)!;
  }
  assert.deepEqual([v.state, v.files.map((f) => f.result)], ['done', ['ok', 'ok', 'missing', 'skipped']]);
  assert.equal(waczVerifyJob('u2', first.id), null);
  const again = startWaczVerify('u2', 'arch-1', file);
  assert.deepEqual([again.state, again.files.length], ['done', 4]);
});

test('wacz: PDF из WACZ — в квоту заказавшего, в ту же запись; повтор и отказ службы — коды', async (t) => {
  const { startWaczPdf, waczPdfJob, cdxTimestamp } = await import('../src/archive/waczPdf.ts');
  const { openRecordFile } = await import('../src/archive/recordFile.ts');
  const { WaczPdfRefused } = await import('../src/ports.ts');
  const d = memory(t);
  const root = await tempDir(t);
  await initArchiveStore(d, root, () => {});
  t.after(() => stopArchiveStore());
  const { owner, dossierId, itemId } = await linkDossier(d, 'https://example.com/pdf');
  const wacz = await demoWacz('https://example.com/pdf/');
  await d.archiveStore.setQuota([owner], 10 * wacz.length, owner);
  const pdf = Buffer.from('%PDF-1.7\n% fake\n');
  const calls: Array<{ url: string; ts: string | null; layout: string; got: number }> = [];
  let refuse: InstanceType<typeof WaczPdfRefused> | null = null;
  (d as { siteArchive: unknown }).siteArchive = {
    demo: false,
    waczPdf: async (src: { size: number; open(): Promise<NodeJS.ReadableStream> }, page: { url: string; ts: string | null; layout: string }) => {
      let got = 0;
      for await (const chunk of await src.open()) got += (chunk as Buffer).length;
      calls.push({ ...page, got });
      if (refuse) throw refuse;
      return { pdf, pages: 2 };
    },
  };
  const signal = new AbortController().signal;
  const attach = () => attachUploadedWacz(d, owner, { dossierId, itemId }, Readable.from([wacz]), wacz.length, signal);
  const order = async (archiveId: string) => {
    const record = (await recordsOf(d, dossierId, itemId)).find((a) => a.id === archiveId)!;
    const file = await openRecordFile(d, record, { dossierId, itemId }, 'wacz');
    assert.notEqual(typeof file, 'string');
    return { userId: owner, dossierId, itemId, record, wacz: file as Exclude<typeof file, string>, layout: 'a4' as const };
  };
  const settle = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const v = waczPdfJob(owner, id)!;
      if (v.state === 'done' || v.state === 'failed') return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('печать не кончилась');
  };

  const first = await attach();
  const o = await order(first);
  const done = await settle(startWaczPdf(d, o).id);
  assert.deepEqual([done.state, done.error, done.pages, done.saved], ['done', null, 2, 'server']);
  // Служба получила весь файл и главную страницу архива со временем записи.
  assert.deepEqual(calls[0], { url: 'https://example.com/pdf/', ts: cdxTimestamp(o.record.at), layout: 'a4', got: wacz.length });
  const rec = (await recordsOf(d, dossierId, itemId)).find((a) => a.id === first)!;
  const added = rec.files.find((f) => f.format === 'pdf')!;
  assert.equal(added.sha256, createHash('sha256').update(pdf).digest('hex'));
  assert.ok(added.storeId && (await readdir(join(root, owner))).includes(`${added.storeId}.pdf`));
  assert.equal((await d.archiveStore.usage(owner)).used, wacz.length + pdf.length);

  // Запись со старым видом (без PDF) — PDF уже есть: файл не остаётся в квоте.
  const again = await settle(startWaczPdf(d, o).id);
  assert.deepEqual([again.state, again.error], ['failed', 'WACZ_PDF_EXISTS']);
  assert.equal((await d.archiveStore.usage(owner)).used, wacz.length + pdf.length);

  // Отказ службы — код задания, записи не меняются.
  const second = await attach();
  refuse = new WaczPdfRefused('NO_PAGE', 'нет страницы');
  const failed = await settle(startWaczPdf(d, await order(second)).id);
  assert.deepEqual([failed.state, failed.error], ['failed', 'WACZ_PDF_NO_PAGE']);
  assert.equal((await recordsOf(d, dossierId, itemId)).find((a) => a.id === second)!.files.length, 1);

  assert.equal(cdxTimestamp('2026-12-17T08:56:03.780Z'), '20261217085603');
  assert.equal(cdxTimestamp('не время'), null);
});
