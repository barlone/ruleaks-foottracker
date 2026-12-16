import { Node } from '@tiptap/react';

// То, чего редактор с кнопками не умеет, но терять не должен: таблицы и картинки Markdown. Без своего узла TipTap
// выбрасывает их при разборе, и первая же правка сохраняла текст уже без них.
//   mdTable — таблица как есть, строками Markdown: её видно и можно править, в текст уходит то же самое;
//   mdImage — картинка плашкой с подписью: её можно оставить, передвинуть или удалить. Сам файл не загружается.
// Всё прочее, что разбор теряет (блок кода после вложенного списка, HTML), ловит losesText.

export const MdTable = Node.create({
  name: 'mdTable',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  parseHTML: () => [{ tag: 'pre[data-md-table]', preserveWhitespace: 'full' }],
  renderHTML: () => ['pre', { 'data-md-table': '' }, 0],
  markdownTokenName: 'table',
  parseMarkdown: (token) => ({ type: 'mdTable', content: [{ type: 'text', text: (token.raw ?? '').trimEnd() }] }),
  renderMarkdown: (node) => (node.content ?? []).map((c) => c.text ?? '').join(''),
});

export const MdImage = Node.create({
  name: 'mdImage',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({
    raw: {
      default: '',
      parseHTML: (el: HTMLElement) => el.getAttribute('data-md-image') ?? '',
      renderHTML: (a: { raw?: string }) => ({ 'data-md-image': a.raw ?? '' }),
    },
    alt: { default: '', parseHTML: (el: HTMLElement) => el.getAttribute('title') ?? '', renderHTML: (a: { alt?: string }) => ({ title: a.alt ?? '' }) },
  }),
  parseHTML: () => [{ tag: 'span[data-md-image]' }],
  renderHTML: ({ node, HTMLAttributes }) => ['span', HTMLAttributes, `🖼 ${node.attrs.alt || '…'}`],
  markdownTokenName: 'image',
  parseMarkdown: (token) => ({ type: 'mdImage', attrs: { raw: token.raw ?? '', alt: token.text ?? '' } }),
  renderMarkdown: (node) => String(node.attrs?.raw ?? ''),
});

const LIST_NUMBER = /^[ \t>]*\d+[.)](?=\s)/gm;

/** Слова текста и сколько раз каждое встречается. Номера пунктов не считаются: редактор нумерует их заново. */
function words(md: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [w] of md.replace(LIST_NUMBER, '').matchAll(/[\p{L}\p{N}]+/gu)) out.set(w, (out.get(w) ?? 0) + 1);
  return out;
}

/** Пропало ли из текста что-нибудь после разбора редактором (after — его же запись обратно в Markdown). */
export function losesText(before: string, after: string): boolean {
  const kept = words(after);
  for (const [w, n] of words(before)) if ((kept.get(w) ?? 0) < n) return true;
  return false;
}
