import assert from 'node:assert/strict';
import net from 'node:net';
import { resolve } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import {
  factStamp, hypothesisStamp, itemStamp, listRowQueries, newId, normalizeQuery, tgIdOf,
  type DossierItem, type ListRow, type ListSearchVariant,
} from '@ft/shared';
import type { Deps } from '../src/ports.ts';
import { tx } from '../src/adapters/postgres/db.ts';
import { exportDossier } from '../src/export/build.ts';
import { applyPackage, previewPackage } from '../src/export/import.ts';
import { parsePackage } from '../src/export/parse.ts';
import { archivePassword } from '../src/export/password.ts';
import { MAX_JSON_VALUES, countValues, readPackage } from '../src/export/read.ts';
import { fits, lineCount } from '../src/pdf/fit.ts';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { dossiersRouter } = await import('../src/routers/dossiers.ts');
const { investigationsRouter } = await import('../src/routers/investigations.ts');

const memory = () => ({ ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null, bot: { getAccess: async () => ({ active: true }) } }) as unknown as Deps;
const person = async (d: Deps, tgId: string) => (await d.users.upsertByTgId({ tgId, displayName: tgId })).id;
const context = (deps: Deps, id: string) => ({ deps, user: { id, settings: {}, access: { active: true } }, sessionId: 's', ip: 'test' }) as never;
const base = (position: number) => ({ id: newId(), position, createdAt: '2026-01-01T00:00:00.000Z' });

test('lost connection inside a transaction rejects it and leaves the process alive', async (t) => {
  const msg = (type: string, b: Buffer) => {
    const l = Buffer.alloc(4);
    l.writeInt32BE(b.length + 4);
    return Buffer.concat([Buffer.from(type), l, b]);
  };
  const ready = msg('Z', Buffer.from('I'));
  const server = net.createServer((s) => {
    let hello = false;
    s.on('error', () => {});
    s.on('data', (d) => {
      if (!hello) {
        hello = true;
        s.write(Buffer.concat([msg('R', Buffer.alloc(4)), ready]));
      } else if (d.includes('BEGIN')) s.write(Buffer.concat([msg('C', Buffer.from('BEGIN\0')), ready]));
      else s.destroy();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const pool = new pg.Pool({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, user: 'x', database: 'x', password: 'x' });
  pool.on('error', () => {});
  t.after(async () => { await pool.end(); server.close(); });
  // Необработанное событие error завалило бы сам тест.
  await assert.rejects(tx(pool, (c) => c.query('SELECT 1')), /terminated/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(pool.totalCount, 0);
});

test('Telegram ID is never assembled from digits of a nick or a link', () => {
  for (const [raw, id] of [['123456789', '123456789'], [' 123 456 789 ', '123456789'], ['ID: 123456789', '123456789'],
    ['@ivan_19851', null], ['ivan_1985123', null], ['-1001234567890', null], ['https://t.me/ivan12345', null], ['', null]] as const) assert.equal(tgIdOf(raw), id, raw);
  assert.equal(normalizeQuery('tgid', 'ivan_1985123'), 'ivan_1985123');
  const variants = [{ id: 'v', kind: 'tgid', columns: ['c'] }] as unknown as ListSearchVariant[];
  const row = (c: string) => ({ id: 'r', cells: { c } }) as unknown as ListRow;
  assert.deepEqual(listRowQueries(row('@ivan_1985123'), variants), []);
  assert.deepEqual(listRowQueries(row('123 456 789'), variants).map((q) => q.value), ['123456789']);
});

test('a stale editor cannot overwrite a note, fact or hypothesis; view changes keep the text', async () => {
  const d = memory();
  const owner = await person(d, '71001');
  const obj = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const note: DossierItem = { ...base(0), type: 'note', markdown: 'first' };
  await d.dossiers.addItems(obj.id, [note], owner);
  const api = dossiersRouter.createCaller(context(d, owner));
  const opened = itemStamp(note);
  await api.updateItem({ id: obj.id, item: { ...note, markdown: 'colleague' }, base: opened });
  await assert.rejects(api.updateItem({ id: obj.id, item: { ...note, markdown: 'mine' }, base: opened }), /ITEM_CHANGED/);
  await api.setItemView({ id: obj.id, itemId: note.id, view: { collapsed: true } });
  let now = (await d.dossiers.get(obj.id))!.items[0] as Extract<DossierItem, { type: 'note' }>;
  assert.deepEqual([now.markdown, now.collapsed], ['colleague', true]);
  // Вид на отпечаток не влияет, и сохранение текста его не сбрасывает.
  await api.updateItem({ id: obj.id, item: { ...note, markdown: 'next' }, base: itemStamp({ ...note, markdown: 'colleague' }) });
  now = (await d.dossiers.get(obj.id))!.items[0] as typeof now;
  assert.deepEqual([now.markdown, now.collapsed], ['next', true]);

  const inv = await d.investigations.create({ ownerId: owner, title: 'I', descriptionMd: '' });
  const iapi = investigationsRouter.createCaller(context(d, owner));
  const fact = { textMd: 'f', occurredAt: null, sources: [], nodeIds: [] };
  const f = (await iapi.upsertFact({ id: inv.id, fact })).facts[0]!;
  await iapi.upsertFact({ id: inv.id, fact: { ...fact, id: f.id, textMd: 'f2' }, base: factStamp(f) });
  await assert.rejects(iapi.upsertFact({ id: inv.id, fact: { ...fact, id: f.id, textMd: 'f3' }, base: factStamp(f) }), /ITEM_CHANGED/);
  const h = (await iapi.upsertHypothesis({ id: inv.id, hypothesis: { title: 'h', textMd: '', status: 'open', evidence: [] } })).hypotheses[0]!;
  // Отметка факта, поставленная при открытом редакторе, остаётся.
  await iapi.setEvidence({ id: inv.id, hypothesisId: h.id, factId: f.id, stance: 'supports' });
  const saved = (await iapi.upsertHypothesis({ id: inv.id, hypothesis: { id: h.id, title: 'h2', textMd: '', status: 'open', evidence: [] }, base: hypothesisStamp(h) })).hypotheses[0]!;
  assert.deepEqual([saved.title, saved.evidence], ['h2', [{ factId: f.id, stance: 'supports' }]]);
  await assert.rejects(iapi.upsertHypothesis({ id: inv.id, hypothesis: { id: h.id, title: 'h3', textMd: '', status: 'open', evidence: [] }, base: hypothesisStamp(h) }), /ITEM_CHANGED/);
});

test('re-import of an own file keeps what the file does not carry', async () => {
  const d = memory();
  const owner = await person(d, '72001');
  const stranger = await person(d, '72002');
  const make = (ownerId: string, kind: 'person' | 'group', title: string) => d.dossiers.create({ ownerId, kind, title, summaryMd: '' });
  const outside = await make(stranger, 'person', 'Outside');
  const inside = await make(owner, 'person', 'Inside');
  const obj = await make(owner, 'group', 'Group');
  const name: DossierItem = { ...base(0), type: 'attribute', key: 'names', label: 'ФИО', value: 'Иванов Иван' };
  const bday: DossierItem = { ...base(1), type: 'attribute', key: 'bdays', label: 'ДР', value: '01.01.1980', parentId: name.id, color: '#ff0000' };
  const archive = (n: string, storage: 'drive') => [{ id: newId(), by: owner, at: '2026-01-02T00:00:00.000Z', storage, files: [
    { format: 'pdf' as const, name: n, size: 1, sha256: '0'.repeat(64), driveFileId: 'x' }] }];
  const link: DossierItem = { ...base(2), type: 'link', url: 'https://example.org/a', platform: 'web', kind: 'web', archives: archive('kept.pdf', 'drive') };
  const note: DossierItem = { ...base(3), type: 'note', markdown: `см. [@Outside](/dossiers/${outside.id})`, collapsed: true };
  const video: DossierItem = { ...base(4), type: 'media', mediaId: newId(), url: 'https://drive.google.com/thumbnail?id=abcdefghijk&sz=w1600', embedUrl: 'https://drive.google.com/file/d/abcdefghijk/preview' };
  await d.dossiers.addItems(obj.id, [name, bday, link, note, video], owner);
  let cur = (await d.dossiers.get(obj.id))!;
  await d.dossiers.update(obj.id, cur.version, { memberIds: [inside.id, outside.id] });
  cur = (await d.dossiers.get(obj.id))!;
  const zip = await exportDossier(d, owner, cur, { id: obj.id, author: '', note: '', password: '', options: { editable: true } });
  const extra: DossierItem = { ...base(5), type: 'link', url: 'https://example.org/later', platform: 'web', kind: 'web', archives: archive('lost.pdf', 'drive') };
  await d.dossiers.addItems(obj.id, [extra], owner);

  const pkg = await parsePackage(Buffer.from(zip.data, 'base64'), '');
  const plan = await previewPackage(d, owner, pkg);
  assert.deepEqual(plan.preview.removedArchives.map((a) => [a.files, a.drive]), [[['lost.pdf'], true]]);
  await applyPackage(d, owner, pkg, plan);
  const after = (await d.dossiers.get(obj.id))!;
  const of = <T extends DossierItem['type']>(type: T) => after.items.filter((i): i is Extract<DossierItem, { type: T }> => i.type === type);
  assert.deepEqual([...after.memberIds].sort(), [inside.id, outside.id].sort());
  const [n, b] = of('attribute');
  assert.deepEqual([b!.parentId, b!.color], [n!.id, '#ff0000']);
  assert.deepEqual(of('link').map((l) => [l.id, l.archives?.[0]?.files[0]?.name]), [[link.id, 'kept.pdf']]);
  assert.deepEqual([of('note')[0]!.markdown, of('note')[0]!.collapsed], [note.markdown, true]);
  assert.equal(of('media')[0]!.embedUrl, video.embedUrl);
});

test('FTX JSON is bounded by size and by number of values', async () => {
  assert.equal(countValues({ a: [1, { b: null }], c: undefined }, 100), 5);
  let deep: unknown = [];
  for (let i = 0; i < 200_000; i++) deep = [deep];
  assert.equal(countValues(deep, 1_000_000), 200_001);
  const ftx = async (meta: string) => {
    const w = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await w.add('version.v1', new TextReader('v1'));
    await w.add('meta.info', new TextReader(meta), { password: await archivePassword(''), encryptionStrength: 3 });
    return w.close();
  };
  const bomb = await ftx(`[${'[],'.repeat(MAX_JSON_VALUES)}0]`);
  await assert.rejects(readPackage(bomb, ''), /FILE_TOO_LARGE/);
  await assert.rejects(parsePackage(bomb, ''), /FILE_TOO_LARGE/);
  await assert.rejects(parsePackage(await ftx(`"${'a'.repeat(33 * 1024 ** 2)}"`), ''), /FILE_TOO_LARGE/);
  await assert.rejects(parsePackage(await ftx('{}'), ''), /BAD_FILE/);
});

test('PDF blocks taller than half a page stay breakable', () => {
  assert.ok(fits({ text: 'короткий текст' }));
  assert.ok(!fits({ text: Array.from({ length: 60 }, () => 'a').join('\n') }));
  assert.ok(!fits({ stack: [{ text: 'a' }, { text: 'b'.repeat(4000) }] }));
  assert.equal(lineCount({ columns: [{ text: 'a\nb' }, { text: 'a' }] }), 2);
  assert.ok(lineCount({ table: { widths: [60, '*'], body: [['x'.repeat(100), 'y']] } }) >= 10);
});
