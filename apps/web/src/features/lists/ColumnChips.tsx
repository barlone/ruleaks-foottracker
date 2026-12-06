import type { ListColumn } from '@ft/shared';
import { t } from '../../lib/i18n.ts';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { columnTitle } from './lists.ts';

/** Колонки списка одной строкой: из чего он состоит, видно не открывая. */
export function ColumnChips({ columns, className }: { columns: ListColumn[]; className?: string }) {
  if (!columns.length) return <div className={`font-mono text-[11px] text-mute ${className ?? ''}`}>{t('структура не задана')}</div>;
  const shown = columns.slice(0, 6);
  return (
    <div className={`flex flex-wrap gap-1 ${className ?? ''}`}>
      {shown.map((c) => (
        <span key={c.id} className="inline-flex items-center gap-1 rounded-sm border border-line-soft px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-dim">
          <AttrGlyph field={c.type} size={11} className="text-mint/70" />
          {columnTitle(c)}
        </span>
      ))}
      {columns.length > shown.length && <span className="px-1 py-0.5 font-mono text-[10px] text-mute">+{columns.length - shown.length}</span>}
    </div>
  );
}
