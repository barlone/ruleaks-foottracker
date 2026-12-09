// Проверка растровой картинки перед тем, как отдать её pdfkit (отчёты pdf/report.ts, pdf/attrReport.ts).
// pdfkit понимает только JPEG и PNG. JPEG он вкладывает как есть, а PNG распаковывает (png-js, zlib без предела
// на результат): файл в сотни килобайт с заявленным размером 16000×16000 развернулся бы в гигабайт в потоке
// вёрстки. Поэтому у PNG сверяется размер из заголовка IHDR.

/** Сколько первых байт файла нужно для проверки: сигнатура PNG (8) + заголовок IHDR до высоты (16). */
export const IMAGE_HEAD_BYTES = 24;

/** Наибольшая площадь PNG, пикселей: 40 Мп — с запасом для снимков экрана и сканов (A4 при 600 dpi — 35 Мп). */
const PNG_MAX_PIXELS = 40_000_000;

/** Формат картинки по первым IMAGE_HEAD_BYTES байтам; null — не JPEG и не PNG, либо PNG слишком большой или битый. */
export function pdfImageKind(head: Uint8Array): 'jpeg' | 'png' | null {
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpeg';
  if (head.length < IMAGE_HEAD_BYTES || head[0] !== 0x89 || head[1] !== 0x50 || head[2] !== 0x4e || head[3] !== 0x47) return null;
  // Первый блок PNG — всегда IHDR: длина (4), «IHDR» (4), ширина (4), высота (4).
  if (head[12] !== 0x49 || head[13] !== 0x48 || head[14] !== 0x44 || head[15] !== 0x52) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const pixels = view.getUint32(16) * view.getUint32(20);
  return pixels > 0 && pixels <= PNG_MAX_PIXELS ? 'png' : null;
}
