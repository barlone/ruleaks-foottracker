/** Сколько знаков назад искать начало ссылки: название досье — до 256, с запасом на экранирование. */
const MAX_TEXT = 1024;

/** Начало текста ссылки, который кончается перед end: парная «[» (в названии бывают свои скобки); -1 — не нашлась. */
function openingBracket(md: string, end: number, from: number): number {
  let depth = 1;
  for (let i = end - 1; i >= Math.max(from, end - MAX_TEXT); i--) {
    const c = md[i];
    if (c !== '[' && c !== ']') continue;
    let slashes = 0;
    while (md[i - 1 - slashes] === '\\') slashes++;
    if (slashes % 2) continue;
    depth += c === ']' ? 1 : -1;
    if (!depth) return i;
  }
  return -1;
}

/**
 * Заменяет адреса ссылок Markdown. tail — выражение для конца ссылки «](адрес)» (с флагом g), to — новый адрес по его
 * группам; null — ссылка убирается, остаётся её текст. Время линейное: начало ищется назад и не дальше MAX_TEXT —
 * текст в файле импорта чужой, а замена идёт в основном потоке.
 */
export function replaceLinks(md: string, tail: RegExp, to: (groups: (string | undefined)[]) => string | null): string {
  let out = '';
  let pos = 0;
  for (const m of md.matchAll(tail)) {
    const url = to(m.slice(1));
    if (url !== null) {
      out += `${md.slice(pos, m.index)}](${url})`;
    } else {
      const open = openingBracket(md, m.index, pos);
      out += open < 0 ? `${md.slice(pos, m.index)}]` : md.slice(pos, open) + md.slice(open + 1, m.index);
    }
    pos = m.index + m[0].length;
  }
  return out + md.slice(pos);
}
