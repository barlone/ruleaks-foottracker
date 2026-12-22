import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { aggregateLeakTuples, listRowQueries, listSearchVariants, parseNameQuery, searchParams, findKind, type LeakCard, type ListResultColumn } from '@ft/shared';

process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
const { HttpGateway } = await import('../src/adapters/http/gateway.ts');
const { GatewayError } = await import('../src/ports.ts');
const { BAD_IMAGE, pdfImage, pdfImageKind, prepareImages } = await import('../src/pdf/images.ts');
const { renderPdf } = await import('../src/pdf/render.ts');

test('gateway: an answer cut in the middle is a connection failure with a Russian text', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
    res.write('{"job":');
    setTimeout(() => res.destroy(), 20);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const g = new HttpGateway({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, timeoutMs: 2000, minIntervalMs: 0 } as never);
  await assert.rejects(
    (g as unknown as { fetchJson: (t: string, p: string, q: object) => Promise<unknown> }).fetchJson('t', '/x', {}),
    (e) => e instanceof GatewayError && /недоступен/.test(e.message),
  );
});

test('names: any Cyrillic letters and an apostrophe are accepted', () => {
  const kind = findKind('name')!;
  const names = (q: string) => { const p = searchParams(kind, q); return [p.name1, p.name2, p.name3]; };
  for (const q of ['Іваненко Іван', 'Ґалаґан Єва', 'Д\'Артаньян Шарль', 'О’Коннор Джон']) assert.equal(parseNameQuery(q).problem, null, q);
  assert.deepEqual(names('Мар’яненко Д`Арк'), ["Мар'яненко", "Д'Арк", '*']);
  assert.deepEqual(names('Иванов \u0418* Андреи\u0306'.replace('И*', 'Иван')), ['Иванов', 'Иван', 'Андрей']);
  assert.deepEqual(names('Їжак І* Є* 01.02.1990'), ['Їжак', 'І', 'Є']);
  for (const q of ['Smith John', "'Иван Пётр", "Иван' Пётр", 'Иванов 5']) assert.ok(parseNameQuery(q).problem, q);
});

test('list search: a row without a (possible) date is searched by the name alone only when that variant is chosen', () => {
  const all = listSearchVariants([{ id: 'n', type: 'names' }, { id: 'b', type: 'bdays' }]);
  const dated = all.filter((v) => v.withBday);
  const plain = all.filter((v) => !v.withBday);
  const q = (b: string, variants: typeof all) => listRowQueries({ id: 'r', cells: { n: 'Иванов Иван', b } }, variants).map((x) => x.value);
  for (const none of ['', '31.02.1990']) {
    assert.deepEqual(q(none, dated), []);
    assert.deepEqual(q(none, all), ['Иванов Иван']);
    assert.deepEqual(q(none, plain), ['Иванов Иван']);
  }
  assert.deepEqual(q('28.02.1990', dated), ['Иванов Иван 28.02.1990']);
  assert.deepEqual(q('28.02.1990', all), ['Иванов Иван 28.02.1990']);
  assert.deepEqual(q('28.02.1990', plain), ['Иванов Иван']);
});

test('folding: merges follow the rules and thousands of records take a moment', () => {
  const cols = [['n', 'names'], ['i', 'inns'], ['p', 'phones', true]].map(([id, field, multi]) => ({ id, field, multi: !!multi, title: id, type: 'text' })) as unknown as ListResultColumn[];
  const card = (tuples: object[]) => [{ leak: 'x', tuples: tuples.map((x, i) => ({ tuple: i, ...x })) }] as unknown as LeakCard[];
  assert.deepEqual(
    aggregateLeakTuples(card([
      { names: ['Иванов Иван'], inns: ['1'], phones: ['79000000001'] },
      { names: ['Иванов Пётр'], inns: ['2'] },
      { names: ['Иванов'], phones: ['79000000001'] },
      { names: ['Иванов Иван Иванович'], inns: ['1'], phones: ['79000000002'] },
    ]), cols),
    [{ n: 'Иванов Иван Иванович', i: '1', p: '79000000002; 79000000001' }, { n: 'Иванов Пётр', i: '2' }],
  );
  const many = card(Array.from({ length: 5000 }, (_, i) => ({ names: [`Иванов${i % 1500} Иван`], ...(i % 3 ? { inns: [String(i % 1500)] } : {}), phones: [`7900${String(i).padStart(7, '0')}`] })));
  const started = performance.now();
  assert.equal(aggregateLeakTuples(many, cols).length, 1500);
  assert.ok(performance.now() - started < 1500);
});

const raw = { create: { width: 40, height: 30, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 0.5 } } } as const;
const url = (mime: string, b: Buffer) => `data:${mime};base64,${b.toString('base64')}`;
const kindOf = (u: string | null) => u && pdfImageKind(Buffer.from(u.slice(u.indexOf(',') + 1), 'base64').subarray(0, 24));

test('pdf images: WebP and GIF are converted, sound files pass unchanged, broken ones become a note', async () => {
  const jpeg = await sharp(raw).jpeg().toBuffer();
  const png = await sharp(raw).flatten().png().toBuffer();
  assert.equal(await pdfImage(url('image/jpeg', jpeg)), url('image/jpeg', jpeg));
  assert.equal(await pdfImage(url('image/png', png)), url('image/png', png));
  assert.equal(kindOf(await pdfImage(url('image/webp', await sharp(raw).webp().toBuffer()))), 'jpeg');
  assert.equal(kindOf(await pdfImage(url('image/avif', await sharp(raw).avif().toBuffer()))), 'jpeg');
  assert.equal(kindOf(await pdfImage(url('image/gif', await sharp(raw).gif().toBuffer()))), 'png');
  const alpha = await pdfImage(url('image/png', await sharp(raw).png().toBuffer()));
  assert.equal((await sharp(Buffer.from(alpha!.split(',')[1]!, 'base64')).metadata()).hasAlpha, false);

  const broken = [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), Buffer.concat([png.subarray(0, 40), Buffer.alloc(200, 7)]), Buffer.from('not an image at all, really')];
  for (const b of broken) assert.equal(await pdfImage(url('image/png', b)), null);
  const content = [{ columns: [{ stack: [{ image: url('image/jpeg', broken[0]!), fit: [10, 10] }, { text: 'подпись' }] }] }];
  await prepareImages(content);
  assert.deepEqual(content[0]!.columns[0]!.stack, [{ ...BAD_IMAGE }, { text: 'подпись' }]);

  // Обрыв посреди файла: из картинки берётся то, что есть.
  const noise = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#fff', noise: { type: 'gaussian', mean: 128, sigma: 40 } } }).jpeg().toBuffer();
  const half = noise.subarray(0, noise.length >> 1);
  const pdf = await renderPdf({
    title: 't', footerTitle: 't', author: '', note: '', password: '',
    content: [...broken, jpeg, png, half, await sharp(raw).webp().toBuffer(), await sharp(raw).png().toBuffer()]
      .map((b) => ({ image: url('image/png', b), fit: [100, 100] })),
  });
  const text = Buffer.from(pdf).toString('latin1');
  assert.ok(text.startsWith('%PDF-'));
  assert.equal(text.match(/\/Subtype \/Image/g)?.length, 5);
});
