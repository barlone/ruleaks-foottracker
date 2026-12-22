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
import { DriveLinkError, downloadPublicDrive, openPublicDrive, setPublicDriveBase, setPublicDriveTimeout } from '../src/archive/driveLink.ts';
import { archiveFileName } from '../src/archive/names.ts';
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
  const { startWaczPdf, waczPdfJob, cancelWaczPdf, cdxTimestamp, WaczPdfRunning } = await import('../src/archive/waczPdf.ts');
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
  let gate: Promise<void> = Promise.resolve();
  (d as { siteArchive: unknown }).siteArchive = {
    demo: false,
    waczPdf: async (src: { size: number; open(): Promise<NodeJS.ReadableStream> }, page: { url: string; ts: string | null; layout: string }) => {
      let got = 0;
      for await (const chunk of await src.open()) got += (chunk as Buffer).length;
      calls.push({ ...page, got });
      await gate;
      if (refuse) throw refuse;
      return { pdf, pages: 2 };
    },
  };
  const signal = new AbortController().signal;
  const attach = () => attachUploadedWacz(d, owner, { dossierId, itemId }, Readable.from([wacz]), wacz.length, signal);
  const order = (archiveId: string, userId = owner) => ({ userId, dossierId, itemId, archiveId, layout: 'a4' as const });
  const recordOf = async (archiveId: string) => (await recordsOf(d, dossierId, itemId)).find((a) => a.id === archiveId)!;
  const settle = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const v = waczPdfJob(owner, id)!;
      if (v.state === 'done' || v.state === 'failed') return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('печать не кончилась');
  };

  const first = await attach();
  const o = order(first);
  const done = await settle(startWaczPdf(d, o).id);
  assert.deepEqual([done.state, done.error, done.pages, done.saved], ['done', null, 2, 'server']);
  // Служба получила весь файл и главную страницу архива со временем записи.
  assert.deepEqual(calls[0], { url: 'https://example.com/pdf/', ts: cdxTimestamp((await recordOf(first)).at), layout: 'a4', got: wacz.length });
  const rec = await recordOf(first);
  const added = rec.files.find((f) => f.format === 'pdf')!;
  assert.equal(added.sha256, createHash('sha256').update(pdf).digest('hex'));
  assert.ok(added.storeId && (await readdir(join(root, owner))).includes(`${added.storeId}.pdf`));
  assert.equal((await d.archiveStore.usage(owner)).used, wacz.length + pdf.length);

  // PDF у записи уже есть (роутер такой заказ не пропустит, но PDF мог появиться, пока задание ждало): службу не зовут.
  const again = await settle(startWaczPdf(d, o).id);
  assert.deepEqual([again.state, again.error, calls.length], ['failed', 'WACZ_PDF_EXISTS', 1]);
  assert.equal((await d.archiveStore.usage(owner)).used, wacz.length + pdf.length);

  // Отказ службы — код задания, записи не меняются.
  const second = await attach();
  refuse = new WaczPdfRefused('NO_PAGE', 'нет страницы');
  const failed = await settle(startWaczPdf(d, order(second)).id);
  assert.deepEqual([failed.state, failed.error], ['failed', 'WACZ_PDF_NO_PAGE']);
  assert.equal((await recordOf(second)).files.length, 1);
  refuse = null;

  // Очередь: пока служба печатает одну запись, вторая ждёт. Повтор заказавшему — то же задание, другому пользователю —
  // отказ; отменённое в очереди закрывается сразу и до службы не доходит; запись, убранную за время ожидания, не печатают.
  const third = await attach();
  let open!: () => void;
  gate = new Promise((r) => { open = r; });
  const before = calls.length;
  const running = startWaczPdf(d, order(second));
  const waiting = startWaczPdf(d, order(third));
  assert.equal(startWaczPdf(d, order(second)).id, running.id);
  assert.throws(() => startWaczPdf(d, order(second, newId())), WaczPdfRunning);
  cancelWaczPdf(owner, waiting.id);
  assert.deepEqual([waczPdfJob(owner, waiting.id)!.state, waczPdfJob(owner, waiting.id)!.error], ['failed', 'ARCHIVE_CANCELLED']);
  const gone = startWaczPdf(d, order(third));
  assert.notEqual(gone.id, waiting.id);
  const link = (await d.dossiers.get(dossierId))!.items.find((i) => i.id === itemId)!;
  await d.dossiers.updateItem(dossierId, { ...link, archives: (await recordsOf(d, dossierId, itemId)).filter((a) => a.id !== third) } as never);
  open();
  assert.equal((await settle(running.id)).state, 'done');
  assert.deepEqual([(await settle(gone.id)).error, calls.length - before], ['ARCHIVE_RECORD_GONE', 1]);
  assert.equal(waczPdfJob(newId(), running.id), null);

  assert.equal(cdxTimestamp('2026-12-17T08:56:03.780Z'), '20261217085603');
  assert.equal(cdxTimestamp('не время'), null);

  // Сохранить PDF некуда — отказ до печати: службу не зовут.
  const { waczPdfRefusal } = await import('../src/archive/waczPdf.ts');
  const fourth = await attach();
  const { used } = await d.archiveStore.usage(owner);
  for (const [quota, want] of [[used, 'STORE_QUOTA'], [0, 'STORE_DENIED']] as const) {
    await d.archiveStore.setQuota([owner], quota, owner);
    const n = calls.length;
    assert.equal((await waczPdfRefusal(d, owner, await recordOf(fourth)))?.message, want);
    const no = await settle(startWaczPdf(d, order(fourth)).id);
    assert.deepEqual([no.state, no.error, calls.length], ['failed', want, n]);
  }
});

test('wacz: клиент печати службы — PDF, коды отказов, старая служба, сорванное чтение файла', async (t) => {
  const { HttpSiteArchiver } = await import('../src/adapters/http/archivebox.ts');
  const { SiteArchiveError, WaczPdfRefused } = await import('../src/ports.ts');
  const pdf = Buffer.from('%PDF-1.7\n% fake\n');
  let answer: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void = () => {};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => answer(req, Buffer.concat(chunks), res));
    req.on('error', () => res.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const api = new HttpSiteArchiver({ apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: 'key', timeoutMs: 5000 } as never);
  const file = Buffer.from('wacz '.repeat(1000));
  const src = { size: file.length, open: async () => Readable.from([file.subarray(0, 100), file.subarray(100)]) };
  const page = { url: 'https://example.com/a?b=1&c=2', ts: '20261219091203', layout: 'single' as const };
  const signal = new AbortController().signal;
  const json = (status: number, body: unknown) => (_q: http.IncomingMessage, _b: Buffer, res: http.ServerResponse) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  };

  let seen: { url: string; key: unknown; length: unknown; body: Buffer } | null = null;
  answer = (req, body, res) => {
    seen = { url: req.url!, key: req.headers['x-archivebox-api-key'], length: req.headers['content-length'], body };
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'X-Pages': '3' }).end(pdf);
  };
  const got = await api.waczPdf(src, page, signal);
  assert.deepEqual([got.pages, got.pdf.equals(pdf)], [3, true]);
  const q = new URL(seen!.url, 'http://x');
  assert.deepEqual(
    [q.pathname, q.searchParams.get('url'), q.searchParams.get('ts'), q.searchParams.get('layout'), seen!.key, seen!.length, seen!.body.equals(file)],
    ['/api/v1/ruleaks/wacz-pdf', page.url, page.ts, 'single', 'key', String(file.length), true],
  );

  const refusal = async () => api.waczPdf(src, { ...page, ts: null }, signal).then(() => null, (e: unknown) => e);
  for (const [status, code, want] of [
    [422, 'PAGE_NOT_IN_ARCHIVE', 'NO_PAGE'], [422, 'WACZ_UNREADABLE', 'UNREADABLE'], [413, 'TOO_BIG', 'TOO_BIG'], [429, 'BUSY', 'BUSY'],
    [504, 'TIMEOUT', 'TIMEOUT'], [500, 'LOCK_BROKEN', 'FAILED'], [422, 'BAD_ARGS', 'FAILED'],
  ] as const) {
    answer = json(status, { code, detail: 'подробности' });
    const e = await refusal();
    assert.ok(e instanceof WaczPdfRefused && e.code === want, `${code} → ${(e as { code?: string })?.code}`);
  }
  // Служба без этой функции, чужой ключ, ответ не PDF, ответ прокси.
  answer = json(404, { detail: 'Not Found' });
  assert.equal(((await refusal()) as InstanceType<typeof WaczPdfRefused>).code, 'UNSUPPORTED');
  answer = json(401, { detail: 'Unauthorized' });
  const auth = await refusal();
  assert.ok(auth instanceof SiteArchiveError && auth.code === 'AUTH');
  answer = (_q, _b, res) => { res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('<html>не PDF</html>'); };
  assert.equal(((await refusal()) as InstanceType<typeof WaczPdfRefused>).code, 'FAILED');
  answer = (_q, _b, res) => { res.writeHead(502, { 'Content-Type': 'text/html' }).end('<html>Bad Gateway</html>'); };
  assert.equal(((await refusal()) as InstanceType<typeof WaczPdfRefused>).code, 'FAILED');

  // Файл пропал, пока читался: ошибка самого файла, а не «служба недоступна» (иначе — ложная тревога о службе).
  const gone = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
  const broken = { size: file.length, open: async () => new Readable({ read() { this.destroy(gone); } }) };
  assert.equal(await api.waczPdf(broken, page, signal).then(() => null, (e: unknown) => e), gone);
  // Источник замолчал на середине или читается дольше срока — SOURCE (файл), а не «служба недоступна».
  const { WACZ_PDF_LIMITS } = await import('../src/adapters/http/archivebox.ts');
  const limits = { ...WACZ_PDF_LIMITS };
  t.after(() => void Object.assign(WACZ_PDF_LIMITS, limits));
  WACZ_PDF_LIMITS.sourceIdleMs = 150;
  let closed = false;
  const silent = {
    size: file.length,
    open: async () => {
      let sent = false;
      return new Readable({
        read() { if (!sent) { sent = true; this.push(file.subarray(0, 100)); } },
        destroy(e, cb) { closed = true; cb(e); },
      });
    },
  };
  const code = (e: unknown) => (e instanceof WaczPdfRefused ? e.code : e instanceof SiteArchiveError ? `site:${e.code}` : String(e));
  const run = (s: typeof src) => api.waczPdf(s as never, page, signal).then(() => 'ok', code);
  assert.deepEqual([await run(silent as never), closed], ['SOURCE', true]);
  const drip = { size: 50, open: async () => Readable.from((async function* () { for (let i = 0; i < 50; i++) { await new Promise((r) => setTimeout(r, 50)); yield Buffer.from('x'); } })()) };
  Object.assign(WACZ_PDF_LIMITS, { uploadMs: 400 });
  assert.equal(await run(drip as never), 'SOURCE');
  // Долгое чтение без пауз срок службы не тратит: он считается только после загрузки.
  Object.assign(WACZ_PDF_LIMITS, { uploadMs: 60_000, serviceMs: 1000 });
  answer = (_q, _b, res) => { res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(pdf); };
  assert.equal(await run(drip as never), 'ok');
  // Сетевой обрыв чтения (тело ответа Диска) — тоже SOURCE.
  const cut = { size: file.length, open: async () => new Readable({ read() { this.destroy(new TypeError('terminated')); } }) };
  assert.equal(await run(cut as never), 'SOURCE');
  // Загружено, а служба молчит — вот это её срок.
  WACZ_PDF_LIMITS.serviceMs = 200;
  answer = () => {};
  assert.equal(await run(src), 'site:TIMEOUT');
  Object.assign(WACZ_PDF_LIMITS, limits);
  // Службы нет вовсе — недоступность.
  const dead = new HttpSiteArchiver({ apiUrl: 'http://127.0.0.1:9', apiKey: 'key', timeoutMs: 5000 } as never);
  const net = await dead.waczPdf(src, page, signal).then(() => null, (e: unknown) => e);
  assert.ok(net instanceof SiteArchiveError && net.code === 'NET', String(net));
});

test('wacz: ссылка Диска — долгое тело не обрывается сроком, молчание — отказ, вырезка куска закрывает источник', async (t) => {
  const MB = 1 << 20;
  const big = 32 * MB;
  let sent = 0;
  let closed: (() => void) | null = null;
  const server = http.createServer((req, res) => {
    const id = new URL(req.url!, 'http://x').searchParams.get('id');
    if (id === 'slow12345678') {
      // Шесть кусков с паузами: всё тело идёт втрое дольше срока, но молчания дольше срока нет.
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 6 });
      let n = 0;
      const timer = setInterval(() => {
        res.write('x');
        if (++n === 6) { clearInterval(timer); res.end(); }
      }, 80);
      return;
    }
    if (id === 'stall1234567') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 100 });
      res.write('начало');
      return;
    }
    if (id === 'silent123456') return; // заголовков нет вовсе
    // Большой файл без Range: сервер пишет, пока читатель не закроет соединение.
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': big });
    res.on('close', () => closed?.());
    const chunk = Buffer.alloc(MB, 1);
    const pump = () => {
      while (sent < big && !res.destroyed) {
        sent += MB;
        if (!res.write(chunk)) return void res.once('drain', pump);
      }
      if (!res.destroyed) res.end();
    };
    pump();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  setPublicDriveBase(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  setPublicDriveTimeout(200);
  t.after(() => setPublicDriveTimeout(60_000));
  const dir = await tempDir(t);

  const slow = await downloadPublicDrive(ref('slow12345678'), join(dir, 'slow'), MB, new AbortController().signal, () => {});
  assert.equal(slow.size, 6);
  await assert.rejects(downloadPublicDrive(ref('stall1234567'), join(dir, 'stall'), MB, new AbortController().signal, () => {}), (e) => e instanceof DriveLinkError && e.code === 'FAILED');
  await assert.rejects(downloadPublicDrive(ref('silent123456'), join(dir, 'silent'), MB, new AbortController().signal, () => {}), (e) => e instanceof DriveLinkError && e.code === 'FAILED');
  // Отмена заказчиком — его ошибка, а не «Google не ответил».
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 30);
  await assert.rejects(downloadPublicDrive(ref('stall1234567'), join(dir, 'cancel'), MB, ctrl.signal, () => {}), (e) => !(e instanceof DriveLinkError));

  // Кусок из ответа без Range: получив свои байты, сервер сайта закрывает соединение, а не докачивает 32 МБ.
  const gone = new Promise<void>((done) => { closed = done; });
  const body = await openPublicDrive(ref('bigfile12345'), big, { start: 5, end: 104 });
  const chunks: Buffer[] = [];
  for await (const c of body as Readable) chunks.push(c as Buffer);
  assert.equal(Buffer.concat(chunks).length, 100);
  await Promise.race([gone, new Promise((_, no) => setTimeout(() => no(new Error('соединение с источником не закрыто')), 3000))]);
  assert.ok(sent < big, `источник дочитан целиком: ${sent}`);
});

/** Поле каталога ZIP у элемента name: offset — смещение от начала его записи каталога. */
function patchDirectory(zipped: Buffer, name: string, offset: number, value: number) {
  for (let at = zipped.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); at >= 0; at = zipped.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), at + 4)) {
    const len = zipped.readUInt16LE(at + 28);
    if (zipped.toString('utf8', at + 46, at + 46 + len) === name) return void zipped.writeUInt32LE(value, at + offset);
  }
  throw new Error(`нет ${name} в каталоге`);
}

test('wacz: чужой файл — повтор datapackage, тысячи страниц, «бомба» и повторы при проверке, сбой источника — не «подменён»', async (t) => {
  const dir = await tempDir(t);
  const sha = (x: string) => `sha256:${createHash('sha256').update(x).digest('hex')}`;
  const source = (path: string, size: number) => rangeSource(size, async (r) => createReadStream(path, r));
  const warc = 'WARC/1.1\r\n'.repeat(20_000);

  // Два datapackage.json: какой из них читать, программы решают по-разному — отказ.
  const twin = await zip([['archive/data.warc.gz', warc], ['datapackage.json', '{"resources":[]}'], ['datapackagX.json', '{"resources":[1]}']]);
  for (let at = twin.indexOf('datapackagX.json'); at >= 0; at = twin.indexOf('datapackagX.json')) twin.write('datapackage.json', at);
  await writeFile(join(dir, 'twin.wacz'), twin);
  await assert.rejects(inspectWacz(join(dir, 'twin.wacz')), (e) => e instanceof WaczRefused);

  // Страниц больше, чем показывается: в список — первые, остальные только считаются (пустые строки — нет).
  const pages = `{"format":"json-pages-1.0","id":"pages"}\n${Array.from({ length: 1234 }, (_, i) => `{"url":"https://example.com/${i}","ts":"2026-01-02T03:04:05Z"}\n`).join('')}\n\n`;
  const many = await zip([['archive/data.warc.gz', warc], ['pages/pages.jsonl', pages], ['datapackage.json', '{"resources":[]}']]);
  await writeFile(join(dir, 'many.wacz'), many);
  const meta = await readWaczMetaFile(join(dir, 'many.wacz'));
  assert.deepEqual([meta.pages?.total, meta.pages?.list.length, meta.pages?.list[0]?.url], [1234, 200, 'https://example.com/0']);

  // «Бомба»: в каталоге записан размер 10 байт, а распаковывается 200 КБ; путь повторён пять раз — читается один раз.
  const dp = JSON.stringify({ resources: Array.from({ length: 5 }, () => ({ path: 'archive/data.warc.gz', hash: sha(warc), bytes: 10 })) });
  const bomb = await zip([['archive/data.warc.gz', warc], ['datapackage.json', dp]]);
  const honest = Buffer.from(bomb);
  patchDirectory(bomb, 'archive/data.warc.gz', 24, 10);
  await writeFile(join(dir, 'bomb.wacz'), bomb);
  await writeFile(join(dir, 'honest.wacz'), honest);
  for (const [name, want] of [['bomb.wacz', 'bad'], ['honest.wacz', 'ok']] as const) {
    let total = 0;
    let read = 0;
    const files = await verifyWaczResources(source(join(dir, name), bomb.length), new AbortController().signal, (n) => { total = n; }, (n) => { read += n; });
    assert.deepEqual(files.map((f) => f.result), Array.from({ length: 5 }, () => want), name);
    assert.ok(read <= total && total < warc.length, `${name}: прочитано ${read} из ${total}`);
  }

  // Сбой чтения посреди файла (сеть до Диска) и источник, отдавший меньше запрошенного, — ошибка проверки, а не
  // «sha256 не совпал»; в готовые ответы она не попадает.
  const plain = await zip([['archive/data.warc.gz', warc], ['datapackage.json', JSON.stringify({ resources: [{ path: 'archive/data.warc.gz', hash: sha(warc) }] })]], 0);
  const path = join(dir, 'plain.wacz');
  await writeFile(path, plain);
  let mode: 'break' | 'short' | 'ok' = 'break';
  const open = async (r?: { start: number; end: number }) => {
    // Запись WARC — первая в файле; каталог ZIP в его конце читается как есть.
    if (!r || r.start > 1000 || r.end - r.start < 10_000 || mode === 'ok') return createReadStream(path, r);
    if (mode === 'short') return createReadStream(path, { start: r.start, end: r.start + 100 });
    return new Readable({ read() { this.push(Buffer.alloc(100)); this.destroy(new Error('связь оборвалась')); } });
  };
  await assert.rejects(verifyWaczResources(rangeSource(plain.length, open), new AbortController().signal, () => {}, () => {}), { message: 'связь оборвалась' });
  mode = 'short';
  await assert.rejects(verifyWaczResources(rangeSource(plain.length, open), new AbortController().signal, () => {}, () => {}), /источник отдал/);

  const file = { size: plain.length, sha256: 'y'.repeat(64), open };
  const wait = async (id: string) => {
    for (let i = 0; i < 100; i++) {
      const v = waczVerifyJob('u1', id)!;
      if (v.state !== 'running') return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('проверка не закончилась');
  };
  const failed = await wait(startWaczVerify('u1', 'arch-broken', file).id);
  assert.deepEqual([failed.state, failed.error], ['failed', 'WACZ_VERIFY_FAILED']);
  mode = 'ok';
  const retry = startWaczVerify('u1', 'arch-broken', file);
  assert.equal(retry.state, 'running');
  assert.deepEqual((await wait(retry.id)).files.map((f) => f.result), ['ok']);

  // Имя файла записи — из адреса в чужом datapackage: длинный хост не выводит его за предел схемы (256).
  assert.ok(archiveFileName(`https://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.com/`, '2026-01-02T03:04:05.000Z', 'wacz').length <= 256);
});

