import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { newId, type Dossier, type DossierItem } from '@ft/shared';
import type { Deps, DossierContent } from '../src/ports.ts';
import { inChunks, wellFormed } from '../src/adapters/postgres/db.ts';
import { validateContent } from '../src/export/import.ts';
import { keepDossier } from '../src/export/merge.ts';
import { MAX_RECORDS, countRecords, type ExportPackage } from '../src/export/read.ts';
import { emailVerdict } from '../src/pages/check.ts';
import { allEmailSites } from '../src/pages/email-sites.ts';
import { markdownToPdf } from '../src/pdf/markdown.ts';

// Исправления четвёртого аудита: отчёты PDF, импорт, правка элементов рядом с чужой правкой, типы связей, проверка
// адресов, аватары VK, прерывание запросов к шлюзу.

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { memoryStore } = await import('../src/deps.ts');
const { dossiersRouter } = await import('../src/routers/dossiers.ts');
const { relationsRouter } = await import('../src/routers/relations.ts');
const { attrSearchPdf } = await import('../src/pdf/attrReport.ts');
const { Report } = await import('../src/pdf/report.ts');
const { execGatewayWork } = await import('../src/tasks/gatewayWork.ts');
const { searchVkPeople } = await import('../src/vk/people.ts');
const { photoUrlOf } = await import('../src/vk/photos.ts');

const memory = () => ({ ...memoryStore(null), soloUserId: null, notifier: null, siteArchive: null, bot: { getAccess: async () => ({ active: true }) } }) as unknown as Deps;
const person = async (d: Deps, tgId: string) => (await d.users.upsertByTgId({ tgId, displayName: tgId })).id;
const context = (deps: Deps, id: string) => ({ deps, user: { id, settings: {}, access: { active: true } }, sessionId: 's', ip: 'test' }) as never;
const base = (position: number) => ({ id: newId(), position, createdAt: '2026-01-01T00:00:00.000Z' });

test('attribute PDF keeps a first record taller than a page', async () => {
  /** Операторов вывода текста в потоках страниц: потерянный блок виден по их числу. */
  const shown = (pdf: Buffer) => {
    let n = 0;
    for (let i = 0; ;) {
      const s = pdf.indexOf('stream\n', i);
      if (s < 0) return n;
      const e = pdf.indexOf('endstream', s);
      try {
        n += (inflateSync(pdf.subarray(s + 7, e)).toString('latin1').match(/\bT[Jj]\b/g) ?? []).length;
      } catch { /* не сжатый поток */ }
      i = e + 9;
    }
  };
  const report = async (phones: number) => {
    const at = new Date().toISOString();
    const tuples = [{ tuple: 1, phones: Array.from({ length: phones }, (_, i) => `7900${1_000_000 + i}`) }, { tuple: 2, phones: ['79001112233'] }];
    const job = { id: 'x', section: 'attr', kind: 'phone', query: 'q', params: {}, deep: false, state: 'done', startedAt: at, finishedAt: at, createdAt: at, result: { job: { leaks: [{ leak: 'Тест', tuples }] } } };
    const r = await attrSearchPdf({ users: { get: async () => null } } as never, 'u', job as never,
      { jobId: 'x', orientation: 'portrait', options: { landscape: false, printing: 'high', copying: true, watermark: '' }, timeZone: 'UTC', filename: 'a' } as never) as unknown as { data: string } | Uint8Array;
    return shown(Buffer.from('data' in r ? Buffer.from(r.data, 'base64') : r));
  };
  assert.ok(await report(200) > await report(20) + 150);
});

test('dossier PDF: a photo row with a long caption stays breakable', async () => {
  const d = memory();
  const owner = await person(d, '91001');
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const flag = async (caption: string) => {
    const obj = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
    const full = await d.dossiers.addItems(obj.id, [{ ...base(0), type: 'media', mediaId: 'x', url: png, album: 'Фото персоны', caption }], owner);
    const report = new Report(d, owner, { id: obj.id, author: '', note: '', password: '', timeZone: 'UTC', options: { photos: true } } as never) as unknown as { dossier(x: Dossier): Promise<unknown[]> };
    const out = await report.dossier(full) as { unbreakable?: boolean; stack?: { text?: string }[] }[];
    return out.find((c) => c.stack?.[0]?.text === 'Фото персоны')!.unbreakable;
  };
  assert.equal(await flag('коротко'), true);
  assert.equal(await flag('слово '.repeat(400)), false);
});

test('Markdown entities are decoded once in text and links, never in code', () => {
  const ctx = { destination: () => null, image: () => null };
  const all: string[] = [];
  const links: string[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (!x || typeof x !== 'object') return;
    const o = x as Record<string, unknown>;
    if (typeof o.text === 'string') all.push(o.text);
    if (typeof o.link === 'string') links.push(o.link);
    Object.values(o).forEach(walk);
  };
  walk(markdownToPdf('Рога &amp; Копыта &lt;x&gt; &amp;lt; &#39;&#x41;&#0; `a &amp; b` [t &amp; u](https://e.ru/?a=1&amp;b=2)\n\n| c &lt; d |\n|---|\n| e &quot; |', ctx));
  const text = all.join('|');
  assert.ok(text.includes("Рога & Копыта <x> &lt; 'A\ufffd"), text);
  assert.ok(text.includes('a &amp; b') && text.includes('t & u') && text.includes('c < d') && text.includes('e "'), text);
  assert.deepEqual([...new Set(links)], ['https://e.ru/?a=1&b=2']);
});

test('import merge: links outside the file survive, hostile text is linear', () => {
  const id = newId();
  const note = (markdown: string): DossierItem => ({ ...base(0), type: 'note', markdown });
  const run = (was: string, now: string) => {
    const previous = { kind: 'person', title: 'A', summaryMd: '', memberIds: [], items: [note(was)], coverMediaUrl: null } as unknown as Dossier;
    const content = { kind: 'person', title: 'A', summaryMd: '', memberIds: [], items: [note(now)], coverMediaUrl: null } as unknown as Omit<DossierContent, 'tagIds'>;
    return (keepDossier(previous, content, { membersOmitted: 0 } as never, new Set()).content.items[0] as { markdown: string }).markdown;
  };
  assert.equal(run(`см. [@Имя [2]](/dossiers/${id})`, 'см. @Имя [2]'), `см. [@Имя [2]](/dossiers/${id})`);
  assert.equal(run(`см. [@Имя](/dossiers/${id})`, 'другой текст'), 'другой текст');
  const t0 = performance.now();
  run('['.repeat(100_000), '['.repeat(100_000));
  assert.ok(performance.now() - t0 < 2000);
});

test('import refuses more records than one transaction should write', () => {
  const pkg = (items: number) => ({
    dossiers: [{ key: 'd1', kind: 'person', title: 'A', summaryMd: '', tags: [], members: [], items: Array(items).fill(null) }],
    investigation: null, relations: [], searches: [], media: new Map(),
  }) as unknown as ExportPackage;
  assert.equal(countRecords(pkg(3)), 13);
  assert.throws(() => validateContent(pkg(MAX_RECORDS)), /FILE_TOO_LARGE/);
});

test('bulk insert chunks keep every row in order', async () => {
  const seen: number[] = [];
  const counts: number[] = [];
  await inChunks(Array.from({ length: 1201 }, (_, n) => ({ n })), async (rows, count) => {
    counts.push(count);
    seen.push(...(JSON.parse(rows) as { n: number }[]).map((r) => r.n));
  });
  assert.deepEqual(counts, [500, 500, 201]);
  assert.deepEqual(seen, Array.from({ length: 1201 }, (_, n) => n));
  await inChunks([], async () => assert.fail());
  assert.equal(wellFormed('a\ud83d 😀'), 'a\ufffd 😀');
});

test('an edit next to the item does not refuse it', async () => {
  const d = memory();
  const owner = await person(d, '92001');
  const obj = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const api = dossiersRouter.createCaller(context(d, owner));
  // Между чтением досье и записью элемента кто-то меняет название: первые times раз.
  let times = 2;
  const atomic = d.atomic;
  d.atomic = (async (...args: Parameters<typeof atomic>) => {
    if (times-- > 0) await d.dossiers.update(obj.id, (await d.dossiers.get(obj.id))!.version, { title: `B${times}` });
    return atomic.apply(d, args);
  }) as typeof atomic;
  const added = await api.addItem({ id: obj.id, item: { type: 'note', markdown: 'текст' } as never });
  assert.deepEqual([added.items.length, added.title], [1, 'B0']);
  times = 1;
  await api.setItemView({ id: obj.id, itemId: added.items[0]!.id, view: { collapsed: true } });
  times = 100;
  await assert.rejects(api.addItem({ id: obj.id, item: { type: 'note', markdown: 'ещё' } as never }), /VERSION_CONFLICT/);
});

test('a relation type used in dossiers the owner cannot edit is not deleted', async () => {
  const d = memory();
  const [me, other] = [await person(d, '93001'), await person(d, '93002')];
  const make = (ownerId: string) => d.dossiers.create({ ownerId, kind: 'person', title: 'A', summaryMd: '' });
  const [a, b, x, y] = [await make(me), await make(me), await make(other), await make(other)];
  const type = await d.relations.createType(me, 'сосед');
  await d.relations.add({ dossierId: a.id, otherId: b.id, typeId: type.id }, me);
  const foreign = await d.relations.add({ dossierId: x.id, otherId: y.id, typeId: type.id }, other);
  const api = relationsRouter.createCaller(context(d, me));
  await assert.rejects(api.removeType({ id: type.id }), /RELATION_TYPE_USED/);
  assert.equal((await d.relations.ofType(type.id)).length, 2);
  // Связь, появившаяся после проверки прав, тоже останавливает удаление.
  await assert.rejects(d.relations.removeType(me, type.id, []), /RELATION_TYPE_USED/);
  await d.relations.remove(foreign.id);
  await api.removeType({ id: type.id });
  assert.equal((await d.relations.list(a.id)).length, 0);
  assert.ok(!(await d.relations.listTypes(me)).some((t) => t.id === type.id));
});

test('rights-only heads carry no covers', async () => {
  const d = memory();
  const owner = await person(d, '94001');
  const obj = await d.dossiers.create({ ownerId: owner, kind: 'person', title: 'A', summaryMd: '' });
  const url = 'https://example.org/a.png';
  const cur = await d.dossiers.addItems(obj.id, [{ ...base(0), type: 'media', mediaId: 'x', url }], owner);
  await d.dossiers.update(obj.id, cur.version, { coverMediaUrl: url });
  assert.equal((await d.dossiers.heads([obj.id]))[0]!.coverMediaUrl, url);
  assert.equal((await d.dossiers.heads([obj.id], { noCovers: true }))[0]!.coverMediaUrl, null);
});

test('an e-mail is «free» only when the site says so', () => {
  const site = (name: string) => allEmailSites(true).find((s) => s.name === name)!;
  assert.equal(emailVerdict(site('Duolingo'), 200, '{"users":[{"username":"a"}]}'), 'claimed');
  assert.equal(emailVerdict(site('Duolingo'), 200, '{"users":[]}'), 'available');
  assert.equal(emailVerdict(site('Duolingo'), 500, '<html>error</html>'), 'unknown');
  assert.equal(emailVerdict(site('Mail.ru'), 200, '{"status":200}'), 'claimed');
  assert.equal(emailVerdict(site('Mail.ru'), 200, '{"status":404}'), 'available');
  assert.equal(emailVerdict(site('Mail.ru'), 502, 'Bad gateway'), 'unknown');
  assert.equal(emailVerdict(site('Instagram'), 200, '{"account_created":false,"errors":{"username":[]}}'), 'available');
  assert.equal(emailVerdict(site('Instagram'), 401, '{"message":"Please wait a few minutes"}'), 'unknown');
});

test('VK avatar address longer than 200 characters is kept whole', async () => {
  const url = `https://sun9-1.userapi.com/s/v1/ig2/${'a'.repeat(400)}.jpg?quality=95&as=32x32`;
  const pool = { call: async () => ({ response: { count: 1, items: [{ id: 1, first_name: 'И', last_name: 'И', photo_100: url }] } }) };
  const r = await searchVkPeople(pool as never, { q: 'Иван' } as never);
  const [sig, data] = r.items[0]!.photo!.split('/').slice(-2);
  assert.equal(photoUrlOf(sig!, data!), url);
});

test('gateway work stops at once when aborted', async () => {
  const run = async (gateway: unknown) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const t0 = performance.now();
    const call = { path: '/ruleaks/v1/x', params: {}, poll: '/ruleaks/v1/job.results' };
    const res = await execGatewayWork({ gateway } as never, 't', { calls: [call, call], maxFails: 5 }, stop.signal);
    assert.equal(res, null);
    assert.ok(performance.now() - t0 < 1000);
  };
  await run({ start: () => new Promise(() => {}) }); // шлюз молчит
  await run({ start: async () => ({ state: 'running', jobId: 'j' }), poll: () => new Promise(() => {}) }); // опрос
  await run({ start: async () => ({ state: 'failed', error: 'x', code: 5 }) }); // пауза после сбоя
});
