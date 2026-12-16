import type { Sharp } from 'sharp';

// Картинки отчётов PDF. pdfkit понимает только JPEG и PNG, битый файл роняет всю вёрстку (у PNG с прозрачностью —
// вместе с потоком), а PNG он распаковывает без предела на результат. Поэтому:
//   • отчёт (report.ts, attrReport.ts) по первым байтам отсеивает то, что картинкой не является (pdfImageKind);
//   • поток вёрстки (worker.ts) перед раскладкой прогоняет каждую картинку через sharp (prepareImages): целый JPEG и
//     простой PNG идут как есть, остальное — WebP, GIF, AVIF, PNG с прозрачностью, файл с ошибками — перекодируется.
//     Что прочитать нельзя, заменяется подписью, а отчёт строится.

/** Сколько первых байт файла нужно для проверки: сигнатура PNG (8) + заголовок IHDR до высоты (16). */
export const IMAGE_HEAD_BYTES = 24;

/** Наибольшая площадь картинки, пикселей: 40 Мп — с запасом для снимков экрана и сканов (A4 при 600 dpi — 35 Мп). */
const MAX_PIXELS = 40_000_000;
/** JPEG вкладывается в PDF без распаковки, sharp проверяет его построчно: предел выше. */
const JPEG_MAX_PIXELS = 200_000_000;

export type PdfImageKind = 'jpeg' | 'png' | 'webp' | 'gif' | 'avif';

/** Формат картинки по первым IMAGE_HEAD_BYTES байтам; null — формат незнаком, либо PNG слишком большой или битый. */
export function pdfImageKind(head: Uint8Array): PdfImageKind | null {
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpeg';
  if (head.length < IMAGE_HEAD_BYTES) return null;
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (ascii(0, 4) === 'GIF8') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(8, 12))) return 'avif';
  // Первый блок PNG — всегда IHDR: длина (4), «IHDR» (4), ширина (4), высота (4).
  if (head[0] !== 0x89 || ascii(1, 4) !== 'PNG' || ascii(12, 16) !== 'IHDR') return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const pixels = view.getUint32(16) * view.getUint32(20);
  return pixels > 0 && pixels <= MAX_PIXELS ? 'png' : null;
}

type Open = (input: Buffer, options: { failOn: 'none' | 'error'; limitInputPixels: number; sequentialRead: boolean }) => Sharp;

let opening: Promise<Open | null> | null = null;

/** sharp — двоичный модуль: не загрузился на этой машине — отчёты строятся и без него, только с JPEG и PNG. */
function loadSharp(): Promise<Open | null> {
  opening ??= import('sharp').then(
    ({ default: sharp }) => {
      sharp.cache(false);
      return sharp as Open;
    },
    (e: unknown) => {
      console.error(`pdf: sharp не загрузился, WebP и GIF в отчёты не попадут: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    },
  );
  return opening;
}

/** Есть ли у JPEG заголовок кадра там, где его ищет pdfkit (он идёт по блокам так же). */
function jpegFrame(b: Buffer): boolean {
  let pos = 2;
  while (pos < b.length) {
    while (pos < b.length && b[pos] !== 0xff) pos++;
    const marker = b[pos + 1];
    if (marker === undefined) return false;
    pos += 2;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) return pos + 8 <= b.length;
    if (pos + 2 > b.length) return false;
    pos += b.readUInt16BE(pos);
  }
  return false;
}

const dataUrl = (mime: string, b: Buffer) => `data:${mime};base64,${b.toString('base64')}`;

/** Картинка (data URL, base64) в виде, который pdfkit точно вложит; null — прочитать её нельзя. */
export async function pdfImage(url: string): Promise<string | null> {
  const comma = url.indexOf(',');
  const buf = Buffer.from(url.slice(comma + 1), 'base64');
  const kind = pdfImageKind(buf.subarray(0, IMAGE_HEAD_BYTES));
  if (!kind) return null;
  const sharp = await loadSharp();
  if (!sharp) return (kind === 'jpeg' && jpegFrame(buf)) || kind === 'png' ? dataUrl(`image/${kind}`, buf) : null;
  const open = (failOn: 'none' | 'error') => sharp(buf, { failOn, limitInputPixels: kind === 'jpeg' ? JPEG_MAX_PIXELS : MAX_PIXELS, sequentialRead: true });
  if (kind === 'jpeg' || kind === 'png') {
    try {
      const m = await open('error').metadata();
      const plain = kind === 'jpeg' ? jpegFrame(buf) : !m.hasAlpha && !m.isProgressive && m.depth === 'uchar';
      if (plain) {
        // Читает файл целиком, не держа его в памяти развёрнутым: обрыв и порча данных видны здесь.
        await open('error').stats();
        return dataUrl(`image/${kind}`, buf);
      }
    } catch {
      // Ниже — вторая попытка: взять из файла всё, что читается.
    }
  }
  try {
    const flat = open('none').rotate().flatten({ background: '#ffffff' }).toColourspace('srgb');
    // У анимации берётся первый кадр. PNG и GIF — рисунки и снимки экрана, им нужно сжатие без потерь.
    return kind === 'png' || kind === 'gif'
      ? dataUrl('image/png', await flat.png().toBuffer())
      : dataUrl('image/jpeg', await flat.jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toBuffer());
  } catch {
    return null;
  }
}

/** Подпись на месте картинки, которую не удалось прочитать. */
export const BAD_IMAGE = { text: '[изображение не читается]', style: 'small' } as const;

/** Подготовить все картинки содержимого (узлы { image: 'data:…' }); нечитаемые заменяются подписью BAD_IMAGE. */
export async function prepareImages(content: unknown): Promise<void> {
  const nodes: Record<string, unknown>[] = [];
  const walk = (x: unknown) => {
    if (Array.isArray(x)) for (const i of x) walk(i);
    else if (x && typeof x === 'object') {
      const node = x as Record<string, unknown>;
      if (typeof node.image === 'string') nodes.push(node);
      else for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v);
    }
  };
  walk(content);
  const ready = new Map<string, string | null>();
  for (const node of nodes) {
    const url = node.image as string;
    if (!ready.has(url)) ready.set(url, await pdfImage(url));
    const image = ready.get(url);
    if (image) node.image = image;
    else {
      delete node.image;
      delete node.fit;
      Object.assign(node, BAD_IMAGE);
    }
  }
}
