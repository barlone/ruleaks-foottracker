import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIST_MAX_ROWS, parseClipboardTable, parseDelimited } from '@ft/shared';
import { guessDelimiter, guessEncoding, previewCsv, readCsv, type CsvEncoding } from '../../web/src/features/lists/csvRead.ts';

// Импорт списка из CSV: разбор текста с разделителем, угадывание кодировки и разделителя, просмотр и чтение файла.

/** Текст в однобайтовой кодировке: обратная таблица к TextDecoder. */
function encode(text: string, encoding: CsvEncoding): Uint8Array {
  if (encoding === 'utf-8') return new TextEncoder().encode(text);
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const b = Buffer.from(text, 'utf16le');
    return new Uint8Array(encoding === 'utf-16be' ? b.swap16() : b);
  }
  const table = new Map<string, number>();
  for (let i = 0; i < 256; i++) table.set(new TextDecoder(encoding).decode(Uint8Array.of(i)), i);
  return Uint8Array.from([...text].map((c) => table.get(c) ?? assert.fail(`нет в ${encoding}: ${c}`)));
}

test('delimited text: quotes, line breaks inside a cell, empty cells, portions', () => {
  const rows = (s: string, d = ';') => parseDelimited(s, d).rows;
  assert.deepEqual(rows('a;b\nc;d\n'), [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(rows('"a;1";"x ""y"" z"\n"две\nстроки";'), [['a;1', 'x "y" z'], ['две\nстроки', '']]);
  assert.deepEqual(rows('ООО "Ромашка";"Луч" завод;"не закрыта\nb;;'), [['ООО "Ромашка"', '"Луч" завод', '"не закрыта'], ['b', '', '']]);
  assert.deepEqual(rows('a\n\nb'), [['a'], [''], ['b']]);
  assert.deepEqual(rows(''), []);
  assert.deepEqual(parseClipboardTable('a\t"b\r\nc"\r\nd\t'), [['a', 'b\nc'], ['d', '']]);

  const text = Array.from({ length: 23 }, (_, i) => `${i};"x\n${i}"`).join('\n');
  const got: string[][] = [];
  for (let next = 0; next >= 0;) {
    const part = parseDelimited(text, ';', { from: next, maxRows: 5 });
    got.push(...part.rows);
    next = part.next;
  }
  assert.deepEqual(got, rows(text));
  assert.equal(got.length, 23);
});

const PEOPLE = 'ФИО;Дата рождения;Телефон\nИванов Иван Иванович;01.02.1980;79990000001\nПЕТРОВА АННА СЕРГЕЕВНА;03.04.1990;79990000002\n';

test('encoding is guessed from the content', () => {
  for (const enc of ['utf-8', 'windows-1251', 'ibm866', 'koi8-u', 'utf-16le', 'utf-16be'] as const) {
    assert.equal(guessEncoding(encode(PEOPLE, enc)), enc);
    // Одни прописные: буквы другой кодировки там — строчные, решает частота.
    assert.equal(guessEncoding(encode(PEOPLE.toUpperCase(), enc)), enc, `${enc}, прописные`);
    assert.equal(previewCsv(encode(PEOPLE, enc), enc, null).sheet.rows[1]![0], 'Иванов Иван Иванович');
  }
  assert.equal(guessEncoding(encode('name;phone\nivan;1', 'utf-8')), 'utf-8');
  // Метка порядка байтов в значение не попадает.
  assert.equal(previewCsv(encode(`\ufeff${PEOPLE}`, 'utf-8'), 'utf-8', null).sheet.rows[0]![0], 'ФИО');
  // Один битый байт UTF-8 не делает файл однобайтовым; о нечитаемом сообщается.
  const torn = Uint8Array.from([...encode(PEOPLE, 'utf-8'), 0xff, 0x0a]);
  assert.equal(guessEncoding(torn), 'utf-8');
  assert.equal(previewCsv(torn, 'utf-8', null).broken, true);
  assert.equal(previewCsv(encode(PEOPLE, 'windows-1251'), 'utf-8', null).broken, true);
});

test('delimiter is guessed by the column count that repeats', () => {
  assert.equal(guessDelimiter(PEOPLE), ';');
  assert.equal(guessDelimiter('a,b,c\n1,"x;y",3\n4,5,6'), ',');
  assert.equal(guessDelimiter('a\tb\n1,5\t2,5\n'), '\t');
  assert.equal(guessDelimiter('a|b\n1|2\n'), '|');
  // Запятые внутри адресов — не разделитель.
  assert.equal(guessDelimiter('1;Москва, Тверская, 1\n2;Тула, Мира, 5\n3;Орёл\n'), ';');
  assert.equal(guessDelimiter('одна колонка\nбез разделителя'), ';');
  assert.equal(previewCsv(encode('sep=|\na;b|c\n', 'utf-8'), 'utf-8', null).delimiter, '|');
});

test('the whole file and its preview agree; empty rows and columns are dropped, the row limit cuts', async () => {
  const small = encode('a;b;;\n;;;\n1;2;;\n3\n', 'utf-8');
  const sheet = await readCsv(small, 'utf-8', ';');
  assert.deepEqual([sheet.width, sheet.rows, sheet.truncated], [2, [['a', 'b'], ['1', '2'], ['3', '']], false]);
  assert.deepEqual(previewCsv(small, 'utf-8', ';').sheet.rows, sheet.rows);

  // Больше образца для просмотра (1 МБ): показаны заголовки и 100 строк, читается всё.
  const lines = Array.from({ length: LIST_MAX_ROWS + 10 }, (_, i) => `Иванов Иван ${i};7999${i}`);
  const big = encode(`ФИО;Телефон\n${lines.join('\n')}\n`, 'utf-8');
  const preview = previewCsv(big, 'utf-8', null);
  assert.deepEqual([preview.sheet.rows.length, preview.delimiter], [101, ';']);
  const all = await readCsv(big, 'utf-8', ';');
  assert.deepEqual([all.rows.length, all.truncated], [LIST_MAX_ROWS + 1, true]);
  assert.deepEqual(all.rows.slice(0, 101), preview.sheet.rows);
  // Огромная строка в начале: образца не хватило — просмотр читает файл целиком.
  const wide = encode(`x;"${'ы'.repeat(700_000)}"\nb;c\n`, 'utf-8');
  assert.deepEqual(previewCsv(wide, 'utf-8', ';').sheet.rows.map((r) => r[0]), ['x', 'b']);

  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(readCsv(small, 'utf-8', ';', ctrl.signal));
});
