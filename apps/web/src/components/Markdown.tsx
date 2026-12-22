import { lazy, Suspense } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Link } from '@tanstack/react-router';
import clsx from 'clsx';
import { MARK_CLOSE_RE, MARK_OPEN_RE, highlightKey, urlUnderscores } from '@ft/shared';
import { PlainEditor } from './PlainEditor.tsx';
import { Spinner, WarnNote } from './ui.tsx';
import { t } from '../lib/i18n.ts';
import type { MarkdownEditorProps } from './MarkdownEditor.tsx';

// Markdown — формат хранения всех текстов (сводки, заметки, факты, гипотезы).
// Упоминание досье: набрать «@» — вставляется обычная ссылка [@Название](/dossiers/<id>),
// поэтому текст остаётся чистым Markdown и читается где угодно.

// Выделение цветом хранится как <mark data-color="yellow">…</mark> (@ft/shared highlight.ts).

interface MdNode {
  type: string; value?: string; url?: string; children?: MdNode[]; data?: Record<string, unknown>;
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/**
 * remark-плагин показа: пара html-узлов <mark …> … </mark> внутри одного абзаца становится элементом mark.
 * Остальной HTML в тексте по-прежнему не исполняется — react-markdown показывает его как текст.
 */
function remarkHighlight() {
  const walk = (node: MdNode) => {
    if (!node.children) return;
    const out: MdNode[] = [];
    const open: MdNode[] = [];
    const push = (n: MdNode) => (open.length ? open[open.length - 1]!.children! : out).push(n);
    for (const child of node.children) {
      walk(child);
      const tag = child.type === 'html' ? (child.value ?? '').trim() : '';
      const m = tag ? MARK_OPEN_RE.exec(tag) : null;
      if (m) {
        const el: MdNode = { type: 'highlight', children: [], data: { hName: 'mark', hProperties: { dataColor: highlightKey(m[1]) } } };
        push(el);
        open.push(el);
      } else if (tag && open.length && MARK_CLOSE_RE.test(tag)) {
        open.pop();
      } else {
        push(child);
      }
    }
    node.children = out;
  };
  return (tree: unknown) => walk(tree as MdNode);
}

/** remark-плагин показа: «_» на конце голого адреса возвращаются в ссылку (@ft/shared bareUrl.ts). */
function remarkBareUrl() {
  const walk = (node: MdNode) => {
    node.children?.forEach((link, i, all) => {
      walk(link);
      const text = link.type === 'link' && link.children?.length === 1 ? link.children[0]! : null;
      const next = all[i + 1];
      if (!text || text.type !== 'text' || !text.value || text.value !== link.url || next?.type !== 'text') return;
      // Голый адрес занимает в тексте ровно свою длину; [адрес](адрес) — длиннее, его не трогаем.
      if ((link.position?.end.offset ?? 0) - (link.position?.start.offset ?? 0) !== text.value.length) return;
      const lost = urlUnderscores(next.value ?? '');
      if (!lost) return;
      link.url += lost;
      text.value += lost;
      next.value = next.value!.slice(lost.length);
    });
  };
  return (tree: unknown) => walk(tree as MdNode);
}

/** Под открытым редактором: текст тем временем изменил кто-то другой. Показывает, что сохранение заменит. */
export function ChangedNote({ current }: { current: string }) {
  return (
    <WarnNote>
      {t('Пока вы правили, этот текст изменил кто-то другой. Сохранение заменит его вашим — перенесите нужное к себе.')}
      <details className="mt-1.5">
        <summary className="cursor-pointer">{t('Показать текущий текст')}</summary>
        <div className="mt-1.5 max-h-60 overflow-auto rounded-md bg-bg-soft p-2 text-text"><MarkdownView source={current} /></div>
      </details>
    </WarnNote>
  );
}

export function MarkdownView({ source, className }: { source: string; className?: string }) {
  if (!source.trim()) return <p className={clsx('font-mono text-sm text-mute', className)}>—</p>;
  return (
    <div className={clsx('md', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBareUrl, remarkHighlight]}
        components={{
          a: ({ href, children }) =>
            href?.startsWith('/') ? (
              <Link to={href} className="mention">{children}</Link>
            ) : (
              <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
            ),
        }}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}

// Редактор (TipTap и ProseMirror — сотни килобайт) лежит в MarkdownEditor.tsx и подгружается, когда его впервые
// открывают: иначе он попадал в стартовый файл сайта через страницы, где редактор — только в диалоге создания.
// Файл редактора не загрузился. Обычная причина — сайт обновили, пока страница была открыта: у файлов сборки новые
// имена, старого уже нет. Markdown — простой текст, поэтому вместо падения даём простое поле: начатое не теряется.
const LazyEditor = lazy(() => import('./MarkdownEditor.tsx').then((m) => ({ default: m.MarkdownEditor }), () => ({ default: FallbackEditor })));

function FallbackEditor(props: MarkdownEditorProps) {
  return <PlainEditor {...props} note={t('Редактор с кнопками не загрузился: вышла новая версия сайта. Текст можно ввести здесь; после обновления страницы редактор вернётся.')} />;
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  return (
    <Suspense fallback={<div className={clsx('grid min-h-[168px] place-items-center rounded-xl border border-line bg-bg-soft', props.className)}><Spinner /></div>}>
      <LazyEditor {...props} />
    </Suspense>
  );
}
