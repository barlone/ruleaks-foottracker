import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { newId } from '@ft/shared';
import { demoWacz } from '../src/adapters/memory/archiver.ts';
import type { Deps } from '../src/ports.ts';

// Папка файлов воркера (worker-files.ts): «воркер» — HTTP-сервер на 127.0.0.1 с протоколом dswg/files.go, файлы — в
// памяти. Подключение готового WACZ из папки, чтение записи кусками, перенос файла, подмена, «не на связи», чужой воркер.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { driveLinkAttachJob, startWorkerAttach } = await import('../src/archive/attach.ts');
const { saveArchive } = await import('../src/archive/save.ts');
const { missingCode, openRecordFile } = await import('../src/archive/recordFile.ts');
const wf = await import('../src/worker-files.ts');

function memory(t: TestContext) {
  const d = {
    ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null,
    bot: { getAccess: async () => ({ active: true }), getApiToken: async () => 'token' }, gateway: {},
  } as unknown as Deps;
  t.after(() => d.authGuard.close?.());
  return d;
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const readAll = async (s: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = [];
  for await (const c of s as AsyncIterable<Buffer>) chunks.push(c);
  return Buffer.concat(chunks);
};

/**
 * Поддельная папка воркера: files — путь → содержимое; lie — на Range отвечать файлом целиком; limit — предел
 * подпапки dsStalker (store.go).
 */
async function fakeWorker(t: TestContext, files: Map<string, Buffer>, opts: { lie?: boolean; limit?: number } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const json = (status: number, v: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    const p = url.searchParams.get('path') ?? '';
    if (url.pathname === '/files/v1/store') {
      const own = [...files].filter(([k]) => k.startsWith('dsStalker/'));
      const used = own.reduce((n, [, v]) => n + v.length, 0);
      if (req.method === 'GET') return json(200, { files: own.map(([path, v]) => ({ path, size: v.length, mtime: 1_700_000_000_000 })), used, limit: opts.limit ?? 0, free: 1e12, truncated: false });
      if (!/^[\w-]+\/[\w-]+\/[\w-]+\.(pdf|wacz)$/.test(p)) return json(400, { error: 'BAD_PATH' });
      if (req.method === 'DELETE') {
        files.delete(`dsStalker/${p}`);
        return json(200, { ok: true });
      }
      const size = Number(req.headers['content-length']);
      if (opts.limit && used + size > opts.limit) {
        req.resume();
        return json(507, { error: 'FULL' });
      }
      const body = await readAll(req);
      if (body.length !== size || sha(body) !== req.headers['x-sha256']) return json(400, { error: 'MISMATCH' });
      files.set(`dsStalker/${p}`, body);
      return json(200, { path: `dsStalker/${p}`, size });
    }
    if (url.pathname === '/files/v1/list') {
      const prefix = p ? `${p}/` : '';
      const names = new Map<string, { dir: boolean; size: number }>();
      for (const [k, v] of files) {
        if (!k.startsWith(prefix)) continue;
        const [head, ...rest] = k.slice(prefix.length).split('/');
        names.set(head!, rest.length ? { dir: true, size: 0 } : { dir: false, size: v.length });
      }
      return json(200, { path: p, entries: [...names].map(([name, e]) => ({ name, ...e, mtime: 1_700_000_000_000 })), truncated: false });
    }
    if (url.pathname === '/files/v1/find') {
      const want = url.searchParams.get('sha256');
      const hit = [...files].find(([, v]) => sha(v) === want);
      return hit ? json(200, { path: hit[0] }) : json(404, { error: 'NOT_FOUND' });
    }
    const body = files.get(p);
    if (!body) return json(404, { error: 'NOT_FOUND' });
    if (url.pathname === '/files/v1/stat') {
      return json(200, { path: p, size: body.length, mtime: 1_700_000_000_000, ...(url.searchParams.get('hash') === '1' ? { sha256: sha(body) } : {}) });
    }
    if (url.pathname === '/files/v1/raw') {
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (!m || opts.lie) {
        res.writeHead(200, { 'Content-Length': body.length });
        return res.end(body);
      }
      const [s, e] = [Number(m[1]), Math.min(Number(m[2]), body.length - 1)];
      res.writeHead(206, { 'Content-Length': e - s + 1, 'Content-Range': `bytes ${s}-${e}/${body.length}` });
      return res.end(body.subarray(s, e + 1));
    }
    json(404, { error: 'NOT_FOUND' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const prev = wf.workerFilesNet.base;
  wf.workerFilesNet.base = () => base;
  wf.forgetVerifiedWorkerFiles();
  t.after(() => {
    wf.workerFilesNet.base = prev;
    server.closeAllConnections();
    server.close();
  });
}

async function setup(d: Deps) {
  const owner = (await d.users.upsertByTgId({ tgId: String(Math.floor(Math.random() * 1e9)), username: null, displayName: 'Владелец' })).id;
  const made = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const itemId = newId();
  await d.dossiers.addItems(made.id, [
    { id: itemId, type: 'link', url: 'https://example.com/page', title: 'страница', kind: 'web', position: 0, createdAt: new Date().toISOString() },
  ] as never, owner);
  const workerId = newId();
  await d.workers.create({ id: workerId, ownerId: owner, name: 'Дом', secretHash: 'x', createdBy: owner, tunnelIp: `10.78.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}` });
  await d.workers.seen(workerId, { capabilities: ['files'], slots: 1, version: '0.4.0', platform: 'test' });
  return { owner, dossierId: made.id, itemId, workerId };
}

async function settle(owner: string, id: string) {
  let v = driveLinkAttachJob(owner, id);
  for (let i = 0; i < 200 && v?.state === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    v = driveLinkAttachJob(owner, id);
  }
  return v;
}


test('worker-files: WACZ из папки воркера — запись, чтение кусками, перенос, подмена, не на связи', async (t) => {
  const wacz = await demoWacz('https://example.com/page');
  const files = new Map([['Дело 1/архив.wacz', wacz], ['Дело 1/фото.jpg', Buffer.from('jpg')]]);
  await fakeWorker(t, files);
  const d = memory(t);
  const { owner, dossierId, itemId, workerId } = await setup(d);

  // Источники и обзор папки — только свой воркер с возможностью files.
  assert.deepEqual(await wf.fileSources(d, owner), [{ id: workerId, name: 'Дом', online: true }]);
  const w = await wf.fileWorker(d, owner, workerId);
  const root = await wf.listFolder(w, '');
  assert.deepEqual(root.entries.map((e) => [e.name, e.dir]), [['Дело 1', true]]);
  await assert.rejects(wf.listFolder(w, '../x'), { message: 'WORKER_PATH_BAD' });

  const started = await startWorkerAttach(d, owner, { dossierId, itemId }, { workerId, path: 'Дело 1/архив.wacz' });
  const view = await settle(owner, started.id);
  assert.equal(view?.state, 'done', view?.error ?? '');
  const item = (await d.dossiers.get(dossierId))!.items.find((i) => i.id === itemId);
  const rec = item?.type === 'link' ? item.archives![0]! : null;
  assert.equal(rec?.storage, 'worker');
  assert.equal(rec?.origin, 'worker');
  assert.equal(rec?.pageUrl, 'https://example.com/page');
  assert.deepEqual(
    { id: rec!.files[0]!.workerId, path: rec!.files[0]!.workerPath, name: rec!.files[0]!.workerName, size: rec!.files[0]!.size, sha: rec!.files[0]!.sha256 },
    { id: workerId, path: 'Дело 1/архив.wacz', name: 'Дом', size: wacz.length, sha: sha(wacz) },
  );

  // Чтение — целиком и куском.
  const place = { dossierId, itemId };
  const f = await openRecordFile(d, rec!, place, 'wacz');
  assert.notEqual(typeof f, 'string', String(f));
  if (typeof f === 'string') return;
  assert.deepEqual(await readAll(await f.open()), wacz);
  assert.deepEqual(await readAll(await f.open({ start: 10, end: 19 })), wacz.subarray(10, 20));

  // Файл переложили — находится по размеру и sha256.
  files.delete('Дело 1/архив.wacz');
  files.set('Архив/перенесён.wacz', wacz);
  wf.forgetVerifiedWorkerFiles();
  const moved = await openRecordFile(d, rec!, place, 'wacz');
  assert.notEqual(typeof moved, 'string', String(moved));

  // На месте файл того же размера, но другой — «изменён»; удалён совсем — «нет».
  files.delete('Архив/перенесён.wacz');
  const forged = Buffer.from(wacz);
  forged[forged.length - 1] = forged[forged.length - 1]! ^ 1;
  files.set('Дело 1/архив.wacz', forged);
  wf.forgetVerifiedWorkerFiles();
  assert.equal(missingCode(await openRecordFile(d, rec!, place, 'wacz') as string), 'WORKER_FILE_CHANGED');
  files.delete('Дело 1/архив.wacz');
  wf.forgetVerifiedWorkerFiles();
  assert.equal(missingCode(await openRecordFile(d, rec!, place, 'wacz') as string), 'WORKER_FILE_NOT_FOUND');

  // Воркер давно не обращался — не на связи.
  (d.workers as unknown as { map: Map<string, { lastSeenAt: string }> }).map.get(workerId)!.lastSeenAt = new Date(Date.now() - 10 * 60_000).toISOString();
  assert.equal(missingCode(await openRecordFile(d, rec!, place, 'wacz') as string), 'WORKER_OFFLINE');
  assert.deepEqual(await wf.fileSources(d, owner), [{ id: workerId, name: 'Дом', online: false }]);
});

test('worker-files: воркер перезапускался — запрос в умершее соединение повторяется в новом, один раз', async (t) => {
  // Второй запрос по тому же соединению обрывается (перезапущенный воркер отвечает RST); dead — и новые соединения тоже.
  let dead = false;
  const seen: number[] = [];
  const served = new Map<Socket, number>();
  const server = http.createServer((req, res) => {
    const n = (served.get(req.socket) ?? 0) + 1;
    served.set(req.socket, n);
    seen.push(n);
    if (n > 1 || dead) return void req.socket.resetAndDestroy();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ entries: [], truncated: false }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const prev = wf.workerFilesNet.base;
  wf.workerFilesNet.base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    wf.workerFilesNet.base = prev;
    server.closeAllConnections();
    server.close();
  });
  const w = { id: newId() } as never;
  assert.deepEqual((await wf.listFolder(w, '')).entries, []);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual((await wf.listFolder(w, '')).entries, []);
  assert.deepEqual(seen, [1, 2, 1]);
  // Сбой в новом соединении — уже «не на связи», без бесконечных повторов.
  dead = true;
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(wf.listFolder(w, ''), /WORKER_OFFLINE/);
  assert.equal(seen.length, 4);
});

test('worker-files: отказы — чужой воркер, без files, путь, не WACZ, Range не по запросу', async (t) => {
  const files = new Map([['a.wacz', Buffer.from('не архив')], ['b.wacz', await demoWacz('https://example.com/b')]]);
  await fakeWorker(t, files);
  const d = memory(t);
  const a = await setup(d);
  const b = await setup(d);
  // Воркер другого пользователя — как будто его нет.
  await assert.rejects(startWorkerAttach(d, a.owner, { dossierId: a.dossierId, itemId: a.itemId }, { workerId: b.workerId, path: 'a.wacz' }), { message: 'WORKER_NOT_FOUND' });
  await assert.rejects(startWorkerAttach(d, a.owner, { dossierId: a.dossierId, itemId: a.itemId }, { workerId: a.workerId, path: '../a.wacz' }), { message: 'WORKER_PATH_BAD' });
  await assert.rejects(startWorkerAttach(d, a.owner, { dossierId: a.dossierId, itemId: a.itemId }, { workerId: a.workerId, path: 'a.jpg' }), { message: 'WORKER_PATH_BAD' });
  // Не редактор досье — отказ до воркера.
  await assert.rejects(startWorkerAttach(d, b.owner, { dossierId: a.dossierId, itemId: a.itemId }, { workerId: b.workerId, path: 'a.wacz' }), { message: 'NOT_FOUND' });

  // Не WACZ — задание неудачно, записи нет.
  const bad = await startWorkerAttach(d, a.owner, { dossierId: a.dossierId, itemId: a.itemId }, { workerId: a.workerId, path: 'a.wacz' });
  assert.deepEqual([(await settle(a.owner, bad.id))?.state, (await settle(a.owner, bad.id))?.error], ['failed', 'WACZ_NOT_WACZ']);

  // Воркер без возможности files (папка не задана) — не источник.
  await d.workers.seen(b.workerId, { capabilities: ['gateway'], slots: 1, version: '0.4.0', platform: 'test' });
  assert.deepEqual(await wf.fileSources(d, b.owner), []);
  await assert.rejects(wf.fileWorker(d, b.owner, b.workerId), { message: 'WORKER_NOT_FOUND' });

  // Воркер ответил на Range файлом целиком — «изменён», а не чужие байты.
  const w = await wf.fileWorker(d, a.owner, a.workerId);
  const size = files.get('b.wacz')!.length;
  const lying = new Map(files);
  await fakeWorker(t, lying, { lie: true });
  await assert.rejects(wf.openWorkerFile(w, 'b.wacz', size, { start: 0, end: 9 }), { message: 'WORKER_FILE_CHANGED' });
  await assert.rejects(wf.openWorkerFile(w, 'b.wacz', size + 1), { message: 'WORKER_FILE_CHANGED' });
});

test('worker path and computer name go only to whoever attached the file', async () => {
  const { hideWorkerPaths } = await import('../src/routers/dossiers.ts');
  const file = { format: 'wacz', name: 'a.wacz', size: 1, sha256: 'a'.repeat(64), workerId: 'w', workerPath: 'Клиенты/Иванов/a.wacz', workerName: 'Дом' };
  const items = [{ id: 'i', type: 'link', archives: [{ id: 'r', by: 'author', files: [file] }] }] as never;
  assert.deepEqual(hideWorkerPaths(items, 'author'), items);
  const seen = hideWorkerPaths(items, 'reader') as unknown as { archives: { files: Record<string, unknown>[] }[] }[];
  assert.deepEqual(seen[0]!.archives[0]!.files[0], { format: 'wacz', name: 'a.wacz', size: 1, sha256: 'a'.repeat(64), workerId: 'w' });
});

test('worker-files: архив сохраняется в папку воркера, читается, удаляется с записью; сверка и нет места', async (t) => {
  const files = new Map<string, Buffer>();
  await fakeWorker(t, files);
  const d = memory(t);
  const { owner, dossierId, itemId, workerId } = await setup(d);
  const pdf = Buffer.from('%PDF-1.7 снятая страница');
  const wacz = await demoWacz('https://example.com/page');
  const part = (b: Buffer) => ({ file: { size: b.length, open: () => Readable.from(b) }, sha256: sha(b) });
  const order = {
    userId: owner, dossierId, itemId, url: 'https://example.com/page', at: new Date().toISOString(), channel: null,
    files: [{ format: 'pdf' as const, ...part(pdf) }, { format: 'wacz' as const, ...part(wacz) }], workerId,
  };

  const archiveId = await saveArchive(d, 'worker', order, new AbortController().signal);
  const rec = (await d.dossiers.get(dossierId))!.items.flatMap((i) => (i.type === 'link' ? i.archives ?? [] : [])).find((a) => a.id === archiveId)!;
  assert.equal(rec.storage, 'worker');
  assert.deepEqual(rec.files.map((f) => [f.format, f.workerPath, f.workerSaved]), [
    ['pdf', `dsStalker/${dossierId}/${itemId}/${archiveId}.pdf`, true], ['wacz', `dsStalker/${dossierId}/${itemId}/${archiveId}.wacz`, true],
  ]);
  assert.deepEqual(files.get(`dsStalker/${dossierId}/${itemId}/${archiveId}.pdf`), pdf);
  // Читается как любой файл записи у воркера.
  const f = await openRecordFile(d, rec, { dossierId, itemId }, 'pdf');
  assert.ok(typeof f !== 'string', f as string);
  assert.deepEqual(await readAll(await f.open()), pdf);

  // Сверка: файл без записи (старый) удаляется, файл записи — нет.
  files.set(`dsStalker/${dossierId}/${itemId}/${newId()}.pdf`, Buffer.from('сирота'));
  files.set(`dsStalker/${newId()}/${itemId}/${newId()}.wacz`, Buffer.from('досье удалено'));
  wf.reconcileWithoutDb(true);
  t.after(() => wf.reconcileWithoutDb(false));
  assert.equal(await wf.reconcileWorkerStore(d, (await d.workers.get(workerId))!), 2);
  assert.deepEqual([...files.keys()].sort(), rec.files.map((x) => x.workerPath).sort());

  // Запись убрана — файлы у воркера удаляются.
  await wf.dropWorkerSaved(d, [rec]);
  assert.equal(files.size, 0);

  // Нет места: отказ WORKER_STORE_FULL, записанное до отказа убрано, запись в досье не появилась.
  await fakeWorker(t, files, { limit: pdf.length + 1 });
  await assert.rejects(saveArchive(d, 'worker', order, new AbortController().signal), /WORKER_STORE_FULL/);
  assert.equal(files.size, 0);
  const left = (await d.dossiers.get(dossierId))!.items.flatMap((i) => (i.type === 'link' ? i.archives ?? [] : []));
  assert.deepEqual(left.map((a) => a.id), [archiveId]);
});

test('worker-files: новая привязка воркера не теряет архивы; подпапка сайта не подключается; тело закрывается при отказе и отмене', async (t) => {
  const d = memory(t);
  const { owner, dossierId, itemId, workerId } = await setup(d);
  const files = new Map<string, Buffer>([['page.wacz', await demoWacz('https://example.com/page')], ['DsStalker/x.wacz', await demoWacz('https://example.com/page')]]);
  await fakeWorker(t, files);
  const w = (await d.workers.get(workerId))!;
  assert.deepEqual((await wf.listFolder(w, '')).entries.map((e) => e.name), ['page.wacz']);
  await assert.rejects(startWorkerAttach(d, owner, { dossierId, itemId }, { workerId, path: 'DsStalker/x.wacz' }), /WORKER_PATH_BAD/);
  files.delete('DsStalker/x.wacz');

  // Архив записан прежней привязкой того же компьютера: сверка с новым id воркера файл не трогает.
  const archiveId = newId();
  const path = wf.workerStorePath({ dossierId, itemId, archiveId }, 'pdf');
  files.set(path, Buffer.from('%PDF-1.4'));
  const cur = (await d.dossiers.get(dossierId))!;
  await d.dossiers.updateItem(dossierId, { ...cur.items[0]!, archives: [{ id: archiveId, by: owner, at: new Date().toISOString(), storage: 'worker',
    files: [{ format: 'pdf', name: 'a.pdf', size: 8, sha256: '0'.repeat(64), workerId: newId(), workerPath: path, workerSaved: true }] }] } as never);
  wf.reconcileWithoutDb(true);
  t.after(() => wf.reconcileWithoutDb(false));
  assert.equal(await wf.reconcileWorkerStore(d, w), 0);
  assert.ok(files.has(path));

  // Источник открывается только когда запрос пойдёт, и закрывается, чем бы тот ни кончился.
  let opened = 0;
  const bodies: Readable[] = [];
  const open = () => {
    opened++;
    const r = Readable.from((function* () { for (let i = 0; i < 64; i++) yield Buffer.alloc(65_536); })());
    bodies.push(r);
    return r;
  };
  const f = { size: 64 * 65_536, sha256: '0'.repeat(64), open };
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(wf.putWorkerFile(w, path, f, stop.signal));
  assert.equal(opened, 0);
  await fakeWorker(t, files, { limit: 100 });
  await assert.rejects(wf.putWorkerFile(w, path, f), /WORKER_STORE_FULL/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(opened, 1);
  assert.ok(bodies[0]!.destroyed);
});
