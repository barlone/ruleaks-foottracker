// Голый адрес в Markdown (без [подписи](…)). По правилам GFM конечные «_» ссылкой не считаются, а у ников соцсетей они
// обычны: https://t.me/ivan_ превращался в ссылку на другого человека — https://t.me/ivan. Конечные подчёркивания
// остаются в адресе. Одно правило на редактор (components/MarkdownEditor.tsx), показ на страницах
// (components/Markdown.tsx) и PDF-отчёт (pdf/markdown.ts).

/** Что может стоять между адресом и пробелом или концом строки, не входя в адрес. */
const TAIL = String.raw`(?=[).,:;!?»"'\]]*(?:[\s<]|$))`;
const BARE_URL_RE = new RegExp(String.raw`^https?:\/\/[^\s<\\]*_${TAIL}`, 'i');
const LOST_RE = new RegExp(`^_+${TAIL}`);

/** Адрес, кончающийся на «_», в начале строки; null — здесь не он, действуют обычные правила. */
export const bareUrl = (src: string): string | null => BARE_URL_RE.exec(src)?.[0] ?? null;

/** Подчёркивания, которые обычные правила отрезали от адреса: text — то, что стоит сразу за ссылкой. */
export const urlUnderscores = (text: string): string => LOST_RE.exec(text)?.[0] ?? '';

/** Правка разбора marked: { tokenizer: BARE_URL_TOKENIZER }. false — разбирать как обычно. */
export const BARE_URL_TOKENIZER = {
  url(src: string) {
    const url = bareUrl(src);
    return url ? { type: 'link' as const, raw: url, text: url, href: url, tokens: [{ type: 'text' as const, raw: url, text: url, escaped: false }] } : false;
  },
};
