import { X } from 'lucide-react';
import type { ListColumn } from '@ft/shared';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { t } from '../../lib/i18n.ts';
import { columnTitle, columnTypeLabel } from './lists.ts';

/** Панель справа от структуры: расширенные свойства колонки. Правки попадают в тот же черновик, что название и тип. */
export function ColumnProperties({ column, editable, onChange, onClose }: {
  column: ListColumn;
  editable: boolean;
  onChange: (patch: Partial<ListColumn>) => void;
  onClose: () => void;
}) {
  return (
    <aside aria-label={t('Свойства колонки')} className="w-full max-w-md shrink-0 rounded-2xl border border-line bg-panel xl:sticky xl:top-0">
      <div className="flex items-start gap-3 border-b border-line px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="font-mono text-[11px] uppercase tracking-wider text-mute">{t('Свойства колонки')}</div>
          <div className="mt-1 flex items-center gap-2 font-semibold">
            <AttrGlyph field={column.type} size={14} className="shrink-0 text-mint/70" />
            <span className="truncate">{columnTitle(column)}</span>
            {column.title && <span className="shrink-0 font-mono text-[11px] font-normal text-mute">{columnTypeLabel(column.type)}</span>}
          </div>
        </div>
        <button type="button" onClick={onClose} title={t('Закрыть')} className="cursor-pointer text-mute transition hover:text-mint">
          <X size={16} />
        </button>
      </div>
      <div className="p-4">
        <label className={editable ? 'flex cursor-pointer items-start gap-2 text-sm' : 'flex items-start gap-2 text-sm'}>
          <input
            type="checkbox"
            checked={!!column.locked}
            disabled={!editable}
            // Снятое свойство не хранится: ключа в колонке нет.
            onChange={(e) => onChange({ locked: e.target.checked || undefined })}
            className="mt-1 shrink-0 accent-[var(--color-mint)]"
          />
          <span className="min-w-0">
            <span className="block font-semibold">{t('Неизменяемая')}</span>
            <span className="mt-0.5 block text-xs text-mute">
              {t('Содержимое колонки нельзя изменить: ни вручную, ни вставкой, ни импортом, ни поиском списком. Строки списка по-прежнему можно удалять. В новых строках такая колонка останется пустой.')}
            </span>
          </span>
        </label>
      </div>
    </aside>
  );
}
