import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import clsx from 'clsx';
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Columns3, ExternalLink, Filter, OctagonX, SearchCheck, Table2 } from 'lucide-react';
import {
  LIST_SEARCH_KINDS, SEARCH_KINDS, TAG_COLORS, listConditionColumns, listSearchColumns, listSearchVariants,
  type DataListSummary, type ListColumn, type ListRowFilter, type ListSearchVariant,
} from '@ft/shared';
import { ColorMark } from '../../components/ColorMark.tsx';
import { VisibilityTag } from '../../components/Sharing.tsx';
import { Card, Empty, Input, Select, Spinner, Tag } from '../../components/ui.tsx';
import { trpc } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { t, tn } from '../../lib/i18n.ts';
import { ColumnChips } from '../lists/ColumnChips.tsx';
import { columnTitle, columnTypeLabel } from '../lists/lists.ts';
import type { ListTargetMode } from './listSearch.ts';
import { chip } from './chip.ts';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';

// Вкладка «Поиск списком» поиска по атрибутам: значения для поиска берутся из одного списка раздела «Списки»,
// найденное пишется в другой. Пока здесь только выбор обоих списков и их проверка; сам пакетный поиск — следующим шагом.

export function ListSearchTab({
  sourceId, targetId, targetMode, variants, filter, targetColumns, onSource, onTarget, onTargetMode, onVariants, onFilter, onTargetColumns,
}: {
  /** Колонки списка результатов, в которые пишет поиск; null — все. */
  targetColumns: ReadonlySet<string> | null;
  onTargetColumns: (ids: Set<string>) => void;
  sourceId: string;
  targetId: string;
  /** Какие строки исходного списка идут в поиск. */
  filter: ListRowFilter;
  onFilter: (f: ListRowFilter) => void;
  /** Отмеченные варианты поиска (ListSearchVariant.id); null — изначальные (defaultOn). */
  variants: ReadonlySet<string> | null;
  onVariants: (ids: Set<string>) => void;
  /** Что делать со строками непустого списка результатов; null — ещё не выбрано. */
  targetMode: ListTargetMode | null;
  onSource: (id: string) => void;
  onTarget: (id: string) => void;
  onTargetMode: (mode: ListTargetMode) => void;
}) {
  const lists = trpc.lists.list.useQuery({ scope: 'all' });
  const all = lists.data ?? [];
  // В список результатов пишет сам поиск — годятся только списки, которые можно править.
  const writable = all.filter((l) => l.role !== 'viewer');
  const source = all.find((l) => l.id === sourceId) ?? null;
  const target = writable.find((l) => l.id === targetId) ?? null;

  if (lists.isLoading) return <Empty><Spinner /></Empty>;
  if (lists.error) return <Card><div className="text-danger">{errorText(lists.error)}</div></Card>;
  if (!all.length) {
    return (
      <Empty>
        {t('Списков пока нет.')}
        <br />
        <Link to="/lists" className="text-mint hover:underline">{t('Создайте список в разделе «Списки»')}</Link>
      </Empty>
    );
  }

  const searchColumns = source ? listSearchColumns(source.columns) : [];
  const allVariants = source ? listSearchVariants(source.columns) : [];
  const chosen = variants ?? new Set(allVariants.filter((v) => v.defaultOn).map((v) => v.id));
  const sameList = !!source && !!target && source.id === target.id;

  return (
    <div className="space-y-6">
      <ListPicker
        title={t('Исходный список')}
        icon={<ArrowUpFromLine size={13} />}
        hint={t('Значения, по которым будет идти поиск.')}
        lists={all}
        value={source}
        onChange={onSource}
        side={source ? <RowFilterBox columns={source.columns} rowCount={source.rowCount} value={filter} onChange={onFilter} /> : null}
      >
        {source && !source.rowCount && <Note tone="danger">{t('Исходный список пуст — искать нечего.')}</Note>}
        {source && !searchColumns.length && (
          <Note tone="danger">
            {t('В исходном списке нет колонок с атрибутами, по которым идёт поиск. Нужна хотя бы одна колонка такого типа: {types}.', {
              types: [...new Set(Object.keys(LIST_SEARCH_KINDS).map(columnTypeLabel))].join(', '),
            })}
          </Note>
        )}
        {source && source.rowCount > 0 && allVariants.length > 0 && (
          <VariantPicker columns={source.columns} variants={allVariants} value={chosen} onChange={onVariants} />
        )}
      </ListPicker>

      <ListPicker
        title={t('Список результатов')}
        icon={<ArrowDownToLine size={13} />}
        hint={t('Куда записывать найденное. Только списки, которые вы можете изменять.')}
        lists={writable}
        value={target}
        onChange={onTarget}
        disabledId={source?.id}
      >
        {sameList && <Note tone="danger">{t('Исходный список и список результатов не могут быть одним и тем же списком.')}</Note>}
        {target && !sameList && target.columns.length > 0 && (
          <ColumnToggle columns={target.columns} value={targetColumns ?? new Set(target.columns.map((c) => c.id))} onChange={onTargetColumns} />
        )}
        {target && !sameList && target.rowCount > 0 && (
          <>
            <Note tone="warn">
              {t('В списке результатов уже есть данные: {n} {rows}.', { n: target.rowCount, rows: tn(target.rowCount, 'строка|строки|строк') })}
            </Note>
            <div className="mt-3 space-y-2 text-sm">
              <ModeRadio value="clear" mode={targetMode} onChange={onTargetMode}>{t('Очистить список результатов')}</ModeRadio>
              <ModeRadio value="append" mode={targetMode} onChange={onTargetMode}>
                {t('Дописать результаты поиска в конец без проверки уникальности строк')}
              </ModeRadio>
              {!targetMode && <div className="font-mono text-[11px] text-mute">{t('Выберите, что делать с имеющимися строками.')}</div>}
            </div>
          </>
        )}
      </ListPicker>
    </div>
  );
}

function ListPicker({
  title, icon, hint, lists, value, onChange, disabledId, side, children,
}: {
  title: string;
  icon: ReactNode;
  hint: string;
  lists: DataListSummary[];
  value: DataListSummary | null;
  onChange: (id: string) => void;
  /** Список, который здесь выбрать нельзя (исходный — в списке результатов). */
  disabledId?: string;
  /** Настройки справа от выбора списка. */
  side?: ReactNode;
  /** Проверки выбранного списка. */
  children?: ReactNode;
}) {
  return (
    <Card className="animate-fade-up" title={<>{icon} {title}</>}>
      <div className={clsx(side && 'grid gap-x-8 gap-y-4 lg:grid-cols-2')}>
        <div>
          <p className="mb-3 text-sm text-dim">{hint}</p>
          {lists.length ? (
            <Select value={value?.id ?? ''} onChange={(e) => onChange(e.target.value)} className="w-full md:max-w-xl">
              <option value="">{t('— выберите список —')}</option>
              {lists.map((l) => (
                <option key={l.id} value={l.id} disabled={l.id === disabledId && l.id !== value?.id}>
                  {l.title} · {l.rowCount} {tn(l.rowCount, 'строка|строки|строк')}
                  {l.id === disabledId ? ` · ${t('исходный')}` : ''}
                </option>
              ))}
            </Select>
          ) : (
            <div className="font-mono text-xs text-mute">{t('Нет списков, которые вы можете изменять.')}</div>
          )}
        </div>
        {side}
      </div>
      {value && (
        <div className="mt-4 rounded-xl border border-line-soft bg-bg-soft p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Table2 size={16} className="text-mint" />
            <Link to="/lists/$id" params={{ id: value.id }} className="font-bold hover:text-mint">{value.title}</Link>
            {value.role !== 'owner' && <Tag>{value.role === 'editor' ? t('правка') : t('чтение')}</Tag>}
            <VisibilityTag v={value.visibility} />
            <Link to="/lists/$id" params={{ id: value.id }} className="ml-auto text-mute hover:text-mint" title={t('Открыть список')}>
              <ExternalLink size={14} />
            </Link>
          </div>
          <ColumnChips columns={value.columns} className="mt-3" />
          <div className="mt-3 flex gap-4 font-mono text-[11px] text-mute">
            <span><b className="text-dim">{value.rowCount}</b> {tn(value.rowCount, 'строка|строки|строк')}</span>
            <span><b className="text-dim">{value.columns.length}</b> {tn(value.columns.length, 'колонка|колонки|колонок')}</span>
          </div>
        </div>
      )}
      {children}
    </Card>
  );
}

/** Целое ≥ 1 из поля ввода; пусто или не число — null («не задано»). */
const positive = (s: string): number | null => {
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
};

/**
 * Отбор строк исходного списка: с какой строки начать, сколько строк взять и условие допуска — флаг или цветовая
 * метка. Строки, не прошедшие условие, пропускаются и в количество не входят.
 */
function RowFilterBox({ columns, rowCount, value, onChange }: { columns: ListColumn[]; rowCount: number; value: ListRowFilter; onChange: (f: ListRowFilter) => void }) {
  const condColumns = listConditionColumns(columns);
  const cond = value.cond && condColumns.some((c) => c.id === value.cond!.columnId) ? value.cond : null;
  const condCol = cond ? condColumns.find((c) => c.id === cond.columnId)! : null;
  const isColor = condCol?.type === 'color';
  const colorValue = cond && cond.value !== 'set' && cond.value !== 'unset' ? cond.value : null;
  const tooFar = value.start !== null && value.start > rowCount;

  return (
    <div className="rounded-xl border border-line-soft p-4">
      <div className="mb-3 flex items-center gap-2 font-mono text-xs text-dim">
        <Filter size={13} className="text-mint" /> {t('Отбор строк — необязательно')}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className="block text-xs text-dim">
          {t('С какой строки')}
          <Input
            type="number"
            min={1}
            value={value.start ?? ''}
            placeholder="1"
            onChange={(e) => onChange({ ...value, start: positive(e.target.value) })}
            className="mt-1 h-9 w-full font-mono"
          />
        </label>
        <label className="block text-xs text-dim">
          {t('Сколько строк искать')}
          <Input
            type="number"
            min={1}
            value={value.count ?? ''}
            placeholder={t('все')}
            onChange={(e) => onChange({ ...value, count: positive(e.target.value) })}
            className="mt-1 h-9 w-full font-mono"
          />
        </label>
      </div>
      <div className="mt-3 text-xs text-dim">
        {t('Условие допуска строки')}
        {!condColumns.length && <div className="mt-1 font-mono text-[11px] text-mute">{t('нет колонок «Флаг» и «Цветовая метка»')}</div>}
        <div className={clsx('mt-1 flex flex-wrap items-center gap-2', !condColumns.length && 'hidden')}>
          <GlyphSelect
            value={condCol?.id ?? ''}
            onChange={(id) => {
              const col = condColumns.find((c) => c.id === id);
              onChange({ ...value, cond: col ? { columnId: col.id, value: 'set' } : null });
            }}
            className="h-9 min-w-0 flex-1"
            items={[
              { value: '', label: t('без условия — все строки') },
              ...condColumns.map((c) => ({ value: c.id, label: `${columnTitle(c)} · ${columnTypeLabel(c.type)}`, icon: attrGlyph(c.type) })),
            ]}
          />
          {cond && (
            <Select
              value={colorValue ? 'color' : cond.value}
              onChange={(e) => onChange({ ...value, cond: { ...cond, value: e.target.value === 'color' ? TAG_COLORS[0] : e.target.value } })}
              className="h-9 min-w-0 flex-1"
            >
              <option value="set">{isColor ? t('есть метка любого цвета') : t('флаг поднят')}</option>
              <option value="unset">{isColor ? t('метки нет') : t('флаг снят')}</option>
              {isColor && <option value="color">{t('метка цвета…')}</option>}
            </Select>
          )}
          {colorValue && (
            <ColorMark value={colorValue} editable onChange={(c) => c && onChange({ ...value, cond: { ...cond!, value: c } })} />
          )}
        </div>
      </div>
      <p className="mt-3 text-xs text-mute">
        {t('Строки, не прошедшие условие, пропускаются и в количество не входят.')}
      </p>
      {tooFar && <Note tone="danger">{t('Начальная строка больше числа строк в списке ({n}).', { n: rowCount })}</Note>}
    </div>
  );
}

/** Колонки списка результатов кнопками: в какие из них пишет поиск; изначально все, «Все» включает или снимает разом. */
function ColumnToggle({ columns, value, onChange }: { columns: ListColumn[]; value: ReadonlySet<string>; onChange: (ids: Set<string>) => void }) {
  const all = columns.every((c) => value.has(c.id));
  const toggle = (id: string) => {
    const next = new Set(value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
        <Columns3 size={13} className="text-mint" /> {t('Колонки, в которые записывать найденное:')}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => onChange(all ? new Set() : new Set(columns.map((c) => c.id)))} className={chip(all)}>
          {t('Все')}
        </button>
        {columns.map((c) => (
          <button key={c.id} type="button" onClick={() => toggle(c.id)} className={chip(value.has(c.id))} title={columnTypeLabel(c.type)}>
            <AttrGlyph field={c.type} size={12} />
            {columnTitle(c)}
          </button>
        ))}
      </div>
      {!columns.some((c) => value.has(c.id)) && <Note tone="danger">{t('Отметьте хотя бы одну колонку.')}</Note>}
    </div>
  );
}

/** Подпись варианта поиска: вид поиска, у ФИО — с датой рождения или без. */
function variantLabel(v: ListSearchVariant): string {
  if (v.kind === 'name') return v.withBday ? t('ФИО + дата рождения') : t('ФИО без даты рождения');
  return t(SEARCH_KINDS.find((k) => k.id === v.kind)?.label ?? v.kind);
}

/** Варианты поиска по колонкам исходного списка: каждый — отдельный поиск по каждой строке. */
function VariantPicker({
  columns, variants, value, onChange,
}: {
  columns: ListColumn[];
  variants: ListSearchVariant[];
  value: ReadonlySet<string>;
  onChange: (ids: Set<string>) => void;
}) {
  const title = (id: string) => {
    const c = columns.find((x) => x.id === id);
    return c ? `«${columnTitle(c)}»` : '?';
  };
  const toggle = (id: string) => {
    const next = new Set(value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
        <SearchCheck size={13} className="text-mint" /> {t('Варианты поиска — по каждой строке списка:')}
      </div>
      <div className="space-y-1.5">
        {variants.map((v) => (
          <label key={v.id} className="flex cursor-pointer flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
            <input type="checkbox" checked={value.has(v.id)} onChange={() => toggle(v.id)} className="accent-[var(--color-mint)] self-center" />
            <span className="inline-flex items-center gap-1.5 self-center font-semibold">
              <AttrGlyph kind={v.kind} size={14} className="text-mint" />
              {v.withBday && <AttrGlyph field="bdays" size={14} className="-ml-0.5 text-mint" />}
              {variantLabel(v)}
            </span>
            <span className="font-mono text-[11px] text-mute">
              {tn(v.columns.length, 'колонка|колонки|колонок')} {v.columns.map(title).join(' + ')}
            </span>
            {v.kind === 'name' && !v.withBday && (
              <span className="w-full pl-6 text-xs text-mute">{t('Без даты рождения совпадений обычно очень много; ФИО нужно полное или «фамилия + оба инициала».')}</span>
            )}
          </label>
        ))}
      </div>
      {!value.size && <Note tone="danger">{t('Отметьте хотя бы один вариант поиска.')}</Note>}
    </div>
  );
}

/** Итог проверки выбранного списка: danger — так искать нельзя, warn — можно, но с выбором, ok — всё в порядке. */
function Note({ tone, children }: { tone: 'danger' | 'warn' | 'ok'; children: ReactNode }) {
  const Icon = tone === 'danger' ? OctagonX : tone === 'warn' ? AlertTriangle : SearchCheck;
  return (
    <div className={clsx('mt-3 flex items-start gap-2 text-sm', tone === 'danger' ? 'text-danger' : tone === 'warn' ? 'text-warn' : 'text-dim')}>
      <Icon size={15} className={clsx('mt-0.5 shrink-0', tone === 'ok' && 'text-mint')} />
      <span>{children}</span>
    </div>
  );
}

function ModeRadio({ value, mode, onChange, children }: { value: ListTargetMode; mode: ListTargetMode | null; onChange: (m: ListTargetMode) => void; children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2">
      <input type="radio" name="list-target-mode" checked={mode === value} onChange={() => onChange(value)} className="accent-[var(--color-mint)]" />
      {children}
    </label>
  );
}
