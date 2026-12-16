import { Textarea } from './ui.tsx';
import { t } from '../lib/i18n.ts';
import type { MarkdownEditorProps } from './MarkdownEditor.tsx';

/** Поле с текстом Markdown без кнопок и подсказки «@»; note — почему вместо редактора оно. */
export function PlainEditor({ value, onChange, placeholder, className, autoFocus, note }: MarkdownEditorProps & { note: string }) {
  return (
    <div className={className}>
      <Textarea rows={6} value={value} autoFocus={autoFocus} placeholder={placeholder ?? t('Текст в Markdown…')} onChange={(e) => onChange(e.target.value)} className="w-full font-mono text-sm" />
      <div className="mt-1 text-xs text-warn">{note}</div>
    </div>
  );
}
