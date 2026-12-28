import { useMemo, useState } from 'react';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import clsx from 'clsx';
import { ArrowRight, GripVertical, Lock, Plus, SlidersHorizontal, Trash2 } from 'lucide-react';
import { ATTR_TYPES, LIST_AUX_TYPES, LIST_MAX_COLUMNS, newId, rowsForColumns, type ListColumn } from '@ft/shared';
import { Button, Empty, Input, WarnNote } from '../../components/ui.tsx';
import { trpc } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { toast } from '../../lib/toast.ts';
import { t, tn } from '../../lib/i18n.ts';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';
import { useRowQueue } from './rowQueue.ts';
import { ColumnProperties } from './ColumnProperties.tsx';
import { StructureFromListButton } from './StructureFromList.tsx';
import { StructureTemplateButtons } from './StructureTemplates.tsx';
import { columnTitle, columnTypeLabel, draftColumns, draftDirty, type ListData, type ListDraft } from './lists.ts';

// Вкладка «Структура»: колонки списка — название, тип, порядок. Правки копятся в черновике и уходят на сервер
// одной кнопкой: удаление колонки и смена типа на флаг / метку (или с них) стирают её значения. Черновик хранит
// страница списка (ListPage): переход на «Данные» и обратно его не теряет.

export function StructureTab({ list, editable, draft: saved, onDraft, onOpenData }: {
  list: ListData;
  editable: boolean;
  draft: ListDraft | null;
  onDraft: (d: ListDraft | null) => void;
  onOpenData: () => void;
}) {
  const utils = trpc.useUtils();
  const queue = useRowQueue(list.id);
  const draft = saved && draftColumns(saved, list.columns);
  const setDraft = (columns: ListColumn[] | null) => onDraft(columns && { columns, known: list.columns.map((c) => c.id) });
  /** Только что добавленная колонка: фокус — в её название. */
  const [focusId, setFocusId] = useState<string | null>(null);
  /** Колонка, свойства которой открыты в панели справа. */
  const [openId, setOpenId] = useState<string | null>(null);
  const columns = draft ?? list.columns;
  const opened = columns.find((c) => c.id === openId);
  const dirty = draftDirty(saved, list.columns);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const save = trpc.lists.saveColumns.useMutation({
    onSuccess: (l) => {
      // Строки, добавленные за время сохранения, ещё не на сервере: на экране остаются они, а не ответ.
      queue.patch((prev) => (queue.hasNext() ? { ...l, rows: rowsForColumns(prev.rows, prev.columns, l.columns) } : l));
      void utils.lists.list.invalidate();
      setDraft(null);
    },
    onError: (e) => {
      toast(errorText(e), 'error');
      queue.reload();
    },
  });
  /** Ждём, пока уйдут правки строк: ответ сервера должен их уже содержать. */
  const [saving, setSaving] = useState(false);
  const onSave = (columns: ListColumn[]) => {
    setSaving(true);
    void queue.run(() => save.mutateAsync({ id: list.id, version: list.version, columns })).catch(() => {}).finally(() => setSaving(false));
  };

  /** Сколько строк заполнено в каждой колонке. */
  const filled = useMemo(() => countFilled(list.rows), [list.rows]);

  // Что сотрётся при сохранении: значения удалённых колонок, колонок, сменивших тип на флаг / метку или с них, и не
  // подходящие колонкам, ставшим PIndex. Названия на это не влияют — на каждую букву строки не пересчитываются.
  const shape = draft ? JSON.stringify(draft.map((c) => [c.id, c.type])) : '';
  const lost = useMemo(() => {
    if (!draft) return [];
    const left = countFilled(rowsForColumns(list.rows, list.columns, draft));
    return list.columns.flatMap((c) => {
      const n = (filled.get(c.id) ?? 0) - (left.get(c.id) ?? 0);
      return n > 0 ? [{ column: c, n }] : [];
    });
  }, [shape, list.rows, list.columns, filled]);

  const change = (id: string, patch: Partial<ListColumn>) => setDraft(columns.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  const add = () => {
    const id = newId();
    setDraft([...columns, { id, title: '', type: 'text' }]);
    setFocusId(id);
  };
  const onDragEnd = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id) return;
    const ids = columns.map((c) => c.id);
    setDraft(arrayMove(columns, ids.indexOf(String(e.active.id)), ids.indexOf(String(e.over.id))));
  };

  return (
    <div className="h-full overflow-auto py-5 pl-6 pr-[30px]">
      <div className="flex flex-col items-start gap-6 xl:flex-row">
      <div className="w-full min-w-0 max-w-4xl space-y-4">
        <p className="text-sm text-dim">
          {t('Колонка — это атрибут (ФИО, ИНН, телефон…) или вспомогательное поле: текст без типа, текстовый список (несколько значений в ячейке через «;»), флаг, цветовая метка. Название можно не задавать — тогда колонка называется по типу.')}
        </p>

        {columns.length === 0 && <Empty>{editable ? t('В списке пока нет колонок — добавьте первую') : t('Структура списка не задана')}</Empty>}

        {columns.length > 0 && (
          <div className="rounded-2xl border border-line bg-panel">
            <div className="grid grid-cols-[1.5rem_2.5rem_minmax(0,1fr)_16rem_6rem_1.5rem_1.5rem] items-center gap-3 border-b border-line px-3 py-2.5 font-mono text-[11px] uppercase tracking-wider text-mute">
              <span />
              <span>№</span>
              <span>{t('Название')}</span>
              <span>{t('Тип')}</span>
              <span className="text-right">{t('Заполнено')}</span>
              <span />
              <span />
            </div>
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
              <SortableContext items={columns.map((c) => c.id)} strategy={verticalListSortingStrategy}>
                {columns.map((c, i) => (
                  <ColumnRow
                    key={c.id}
                    column={c}
                    index={i}
                    editable={editable}
                    filled={filled.get(c.id) ?? 0}
                    autoFocus={c.id === focusId}
                    onChange={(patch) => change(c.id, patch)}
                    opened={c.id === openId}
                    onOpen={() => setOpenId(c.id === openId ? null : c.id)}
                    onRemove={() => setDraft(columns.filter((x) => x.id !== c.id))}
                  />
                ))}
              </SortableContext>
            </DndContext>
          </div>
        )}

        {lost.length > 0 && (
          <WarnNote>
            {t('При сохранении будут стёрты значения колонок: {names}', { names: lost.map(({ column, n }) => `«${columnTitle(column)}» (${n})`).join(', ') })}
          </WarnNote>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {editable && (
            <Button onClick={add} disabled={columns.length >= LIST_MAX_COLUMNS}><Plus size={16} /> {t('Добавить колонку')}</Button>
          )}
          <StructureTemplateButtons columns={columns} listTitle={list.title} onApply={editable ? setDraft : null} />
          {editable && <StructureFromListButton listId={list.id} columns={columns} onApply={setDraft} />}
          <div className="ml-auto flex items-center gap-2">
            {dirty ? (
              <>
                <Button variant="ghost" onClick={() => setDraft(null)}>{t('Отмена')}</Button>
                <Button variant="primary" disabled={saving} onClick={() => onSave(draft!)}>
                  {t('Сохранить структуру')}
                </Button>
              </>
            ) : (
              list.columns.length > 0 && <Button variant="ghost" onClick={onOpenData}>{t('К данным')} <ArrowRight size={15} /></Button>
            )}
          </div>
        </div>
      </div>
      {opened && (
        <ColumnProperties key={opened.id} column={opened} editable={editable} onChange={(patch) => change(opened.id, patch)} onClose={() => setOpenId(null)} />
      )}
      </div>
    </div>
  );
}

/** Ключ строки (id колонки) → сколько строк с ним. */
function countFilled(rows: ListData['rows']): Map<string, number> {
  const n = new Map<string, number>();
  for (const r of rows) for (const id of Object.keys(r.cells)) n.set(id, (n.get(id) ?? 0) + 1);
  return n;
}

function ColumnRow({
  column, index, editable, filled, autoFocus, opened, onChange, onOpen, onRemove,
}: {
  column: ListColumn;
  index: number;
  editable: boolean;
  filled: number;
  autoFocus: boolean;
  /** Её свойства открыты в панели справа. */
  opened: boolean;
  onChange: (patch: Partial<ListColumn>) => void;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: column.id, disabled: !editable });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={clsx(
        'grid grid-cols-[1.5rem_2.5rem_minmax(0,1fr)_16rem_6rem_1.5rem_1.5rem] items-center gap-3 border-b border-line-soft px-3 py-2 last:border-0',
        opened && 'bg-mint/5',
        isDragging && 'relative z-10 bg-panel shadow-glow-sm',
      )}
    >
      {editable ? (
        <span ref={setActivatorNodeRef} {...attributes} {...listeners} title={t('Перетащить')} className="inline-flex cursor-grab items-center text-mute transition hover:text-mint active:cursor-grabbing">
          <GripVertical size={16} />
        </span>
      ) : <span />}
      <span className="flex items-center gap-1 font-mono text-xs text-mute">
        {index + 1}
        {column.locked && <span title={t('Неизменяемая')} className="text-warn"><Lock size={11} /></span>}
      </span>
      {editable ? (
        <>
          <Input
            autoFocus={autoFocus}
            value={column.title}
            maxLength={64}
            onChange={(e) => onChange({ title: e.target.value })}
            placeholder={columnTypeLabel(column.type)}
            className="h-9!"
          />
          <GlyphSelect
            value={column.type}
            // Смена типа может стереть значения: у неизменяемой колонки — только после снятия свойства.
            disabled={column.locked}
            onChange={(type) => onChange({ type })}
            className="h-9! w-full"
            items={[
              { group: t('Вспомогательные') },
              ...LIST_AUX_TYPES.map((x) => ({ value: x.key, label: t(x.label), icon: attrGlyph(x.key) })),
              { group: t('Атрибуты') },
              ...ATTR_TYPES.map((x) => ({ value: x.key, label: t(x.label), icon: attrGlyph(x.key) })),
            ]}
          />
        </>
      ) : (
        <>
          <span className="truncate text-sm font-semibold">{columnTitle(column)}</span>
          <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-dim">
            <AttrGlyph field={column.type} size={12} className="text-mint/70" />
            <span className="truncate">{columnTypeLabel(column.type)}</span>
          </span>
        </>
      )}
      <span className="text-right font-mono text-xs text-mute" title={tn(filled, 'заполнена {n} строка|заполнены {n} строки|заполнено {n} строк')}>{filled || '—'}</span>
      {editable ? (
        <button
          type="button"
          onClick={onRemove}
          disabled={column.locked}
          title={column.locked ? t('Колонка неизменяемая: чтобы удалить её, снимите это свойство') : t('Удалить колонку')}
          className="inline-flex cursor-pointer items-center text-mute transition hover:text-danger disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:text-mute"
        >
          <Trash2 size={15} />
        </button>
      ) : <span />}
      <button
        type="button"
        onClick={onOpen}
        aria-pressed={opened}
        title={t('Свойства колонки')}
        className={clsx('inline-flex cursor-pointer items-center transition hover:text-mint', opened ? 'text-mint' : 'text-mute')}
      >
        <SlidersHorizontal size={15} />
      </button>
    </div>
  );
}
