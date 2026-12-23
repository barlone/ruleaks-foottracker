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
  // Порядок слов и ошибка записи в 1–2 буквы — то же ФИО; дата рождения или ИНН по-прежнему разводят людей.
  const people = [['n', 'names'], ['b', 'bdays'], ['i', 'inns'], ['s', 'snilss']].map(([id, field]) => ({ id, field, multi: false })) as unknown as ListResultColumn[];
  const fold = (...tuples: object[]) => aggregateLeakTuples(card(tuples), people);
  assert.deepEqual(
    fold({ names: ['Иван Краснов Николаевич'], bdays: ['18.02.1988'], snilss: ['21230592008'] }, { names: ['Краснов Иван Николаевич'], bdays: ['1988-02-18'], inns: ['180101506238'] }),
    [{ n: 'Иван Краснов Николаевич', b: '18.02.1988', i: '180101506238', s: '21230592008' }],
  );
  assert.equal(fold({ names: ['Бормотов Алексей Вячеславович'], inns: ['1'] }, { names: ['Вечеславович Алексей Борматов'], bdays: ['26.10.1979'] }).length, 1);
  assert.equal(fold({ names: ['Бахтин Андрей'], inns: ['1'] }, { names: ['Сергеевич Андрей Бахтин'] }, { names: ['Бахтин Сергеевич Андрей'], bdays: ['28.07.1987'] }).length, 1);
  for (const [x, y] of [['Иванов Иван Иванович', 'Иванов Илья Иванович'], ['Ли Ян', 'Ли Ия'], ['Иванов Иван', 'Иван Иванович Петров'], ['Иванов Пётр Ильич', 'Петров Иван Ильич'], ['Краснов Иван Николаевич', 'Краснова Ивана Николаевна']]) {
    assert.equal(fold({ names: [x] }, { names: [y] }).length, 2, `${x} / ${y}`);
    assert.equal(fold({ names: [y] }, { names: [x] }).length, 2, `${y} / ${x}`);
  }
  assert.equal(fold({ names: ['Иван Краснов Николаевич'], bdays: ['18.02.1988'] }, { names: ['Краснов Иван Николаевич'], bdays: ['18.02.1989'] }).length, 2);
  // Запись без ИНН идёт к точно такому же ФИО, а не к похожему.
  assert.deepEqual(
    fold({ names: ['Борматов Алексей'], inns: ['1'] }, { names: ['Бормотов Алексей'], inns: ['2'] }, { names: ['Алексей Бормотов'], bdays: ['26.10.1979'] }).map((r) => [r.i, r.b]),
    [['1', undefined], ['2', '26.10.1979']],
  );

  // Записи одного человека (правило единственного варианта) — одной строкой и при разных ИНН: берётся самый частый.
  const person = card([{ names: ['Краснов Иван'], inns: ['1'] }, { names: ['Краснов Иван Николаевич'], inns: ['2'], snilss: ['7'] }, { names: ['Иван Краснов'], inns: ['2'] }]);
  assert.equal(aggregateLeakTuples(person, people).length, 2);
  assert.deepEqual(aggregateLeakTuples([], people, { one: [person] }), [{ n: 'Краснов Иван Николаевич', i: '2', s: '7' }]);
  // Найденное другим поиском присоединяется к этой строке по обычным правилам.
  const other = [{ leak: 'y', tuples: [{ tuple: 0, names: ['Краснов Иван'], bdays: ['18.02.1988'] }, { tuple: 1, names: ['Петров Пётр'] }] }] as unknown as LeakCard[];
  assert.deepEqual(aggregateLeakTuples(other, people, { one: [person] }).map((r) => [r.n, r.b]), [['Краснов Иван Николаевич', '18.02.1988'], ['Петров Пётр', undefined]]);

  // Указатель строк (отбор по ключам ФИО с перестановками и опечатками) не меняет итог полного перебора.
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const typo = (w: string) => (rnd(5) ? w : rnd(2) ? w.slice(0, -1) : `${w.slice(0, 2)}ъ${w.slice(3)}`);
  const pick = (list: string[]) => typo(list[rnd(list.length)]!);
  for (let round = 0; round < 150; round++) {
    const leaks = card(Array.from({ length: 5 + rnd(50) }, () => ({
      names: rnd(9) ? [[pick(['Краснов', 'Дорохов', 'Бормотов', 'Ли']), pick(['Иван', 'Олег', 'Алексей']), pick(['Николаевич', 'Евгеньевич'])].slice(0, 1 + rnd(3)).sort(() => rnd(3) - 1).join(' ')] : undefined,
      bdays: rnd(3) ? [`0${1 + rnd(3)}.01.1980`] : undefined,
      inns: rnd(4) ? undefined : [String(rnd(5))],
    })));
    assert.deepEqual(aggregateLeakTuples(leaks, people), aggregateLeakTuples(leaks, people, { scan: true }));
  }

  // Фамилии различаются не меньше чем в три буквы — иначе это было бы одно ФИО с ошибкой записи.
  const surname = (k: number) => [...String(k)].map((d) => 'абвгдежзик'[Number(d)]!.repeat(3)).join('');
  const many = card(Array.from({ length: 5000 }, (_, i) => ({ names: [`Иванов${surname(i % 1500)} Иван`], ...(i % 3 ? { inns: [String(i % 1500)] } : {}), phones: [`7900${String(i).padStart(7, '0')}`] })));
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
