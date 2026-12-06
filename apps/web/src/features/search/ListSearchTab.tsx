import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import clsx from 'clsx';
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, ExternalLink, OctagonX, SearchCheck, Table2 } from 'lucide-react';
import { LIST_SEARCH_KINDS, listSearchColumns, type DataListSummary } from '@ft/shared';
import { VisibilityTag } from '../../components/Sharing.tsx';
import { Card, Empty, Select, Spinner, Tag } from '../../components/ui.tsx';
import { trpc } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { t, tn } from '../../lib/i18n.ts';
import { ColumnChips } from '../lists/ColumnChips.tsx';
import { columnTitle, columnTypeLabel } from '../lists/lists.ts';
import type { ListTargetMode } from './listSearch.ts';

// Вкладка «Поиск списком» поиска по атрибутам: значения для поиска берутся из одного списка раздела «Списки»,
// найденное пишется в другой. Пока здесь только выбор обоих списков и их проверка; сам пакетный поиск — следующим шагом.

export function ListSearchTab({
  sourceId, targetId, targetMode, onSource, onTarget, onTargetMode,
}: {
  sourceId: string;
  targetId: string;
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
      >
        {source && !source.rowCount && <Note tone="danger">{t('Исходный список пуст — искать нечего.')}</Note>}
        {source && !searchColumns.length && (
          <Note tone="danger">
            {t('В исходном списке нет колонок с атрибутами, по которым идёт поиск. Нужна хотя бы одна колонка такого типа: {types}.', {
              types: [...new Set(Object.keys(LIST_SEARCH_KINDS).map(columnTypeLabel))].join(', '),
            })}
          </Note>
        )}
        {source && source.rowCount > 0 && searchColumns.length > 0 && (
          <Note tone="ok">{t('Поиск пойдёт по колонкам: {columns}.', { columns: searchColumns.map(columnTitle).join(', ') })}</Note>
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
  title, icon, hint, lists, value, onChange, disabledId, children,
}: {
  title: string;
  icon: ReactNode;
  hint: string;
  lists: DataListSummary[];
  value: DataListSummary | null;
  onChange: (id: string) => void;
  /** Список, который здесь выбрать нельзя (исходный — в списке результатов). */
  disabledId?: string;
  /** Проверки выбранного списка. */
  children?: ReactNode;
}) {
  return (
    <Card className="animate-fade-up" title={<>{icon} {title}</>}>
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
