import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { ArrowDownToLine, ArrowUpFromLine, ExternalLink, Table2 } from 'lucide-react';
import type { DataListSummary } from '@ft/shared';
import { VisibilityTag } from '../../components/Sharing.tsx';
import { Card, Empty, Select, Spinner, Tag } from '../../components/ui.tsx';
import { trpc } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { t, tn } from '../../lib/i18n.ts';
import { ColumnChips } from '../lists/ColumnChips.tsx';

// Вкладка «Поиск списком» поиска по атрибутам: значения для поиска берутся из одного списка раздела «Списки»,
// найденное пишется в другой. Пока здесь только выбор обоих списков; сам пакетный поиск — следующим шагом.

export function ListSearchTab({
  sourceId, targetId, onSource, onTarget,
}: {
  sourceId: string;
  targetId: string;
  onSource: (id: string) => void;
  onTarget: (id: string) => void;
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

  return (
    <div className="space-y-6">
      <ListPicker
        title={t('Исходный список')}
        icon={<ArrowUpFromLine size={13} />}
        hint={t('Значения, по которым будет идти поиск.')}
        lists={all}
        value={source}
        onChange={onSource}
      />
      <ListPicker
        title={t('Список результатов')}
        icon={<ArrowDownToLine size={13} />}
        hint={t('Куда записывать найденное. Только списки, которые вы можете изменять.')}
        lists={writable}
        value={target}
        onChange={onTarget}
        warning={target && source && target.id === source.id ? t('Это тот же список, что и исходный: найденное допишется в него.') : null}
      />
    </div>
  );
}

function ListPicker({
  title, icon, hint, lists, value, onChange, warning,
}: {
  title: string;
  icon: ReactNode;
  hint: string;
  lists: DataListSummary[];
  value: DataListSummary | null;
  onChange: (id: string) => void;
  warning?: string | null;
}) {
  return (
    <Card className="animate-fade-up" title={<>{icon} {title}</>}>
      <p className="mb-3 text-sm text-dim">{hint}</p>
      {lists.length ? (
        <Select value={value?.id ?? ''} onChange={(e) => onChange(e.target.value)} className="w-full md:max-w-xl">
          <option value="">{t('— выберите список —')}</option>
          {lists.map((l) => (
            <option key={l.id} value={l.id}>
              {l.title} · {l.rowCount} {tn(l.rowCount, 'строка|строки|строк')}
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
      {warning && <Tag tone="warn" className="mt-3">{warning}</Tag>}
    </Card>
  );
}
