import { useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Plus, Table2 } from 'lucide-react';
import type { ListColumn } from '@ft/shared';
import { VisibilityTag } from '../../components/Sharing.tsx';
import { ViewToggle } from '../../components/ListView.tsx';
import { rememberedScope, tableCls, useListView } from '../../lib/listView.ts';
import { TagFilter, TagList } from '../../components/Tags.tsx';
import { Button, Dialog, Empty, Field, Input, Segmented, Spinner, Tag } from '../../components/ui.tsx';
import { MarkdownEditor } from '../../components/Markdown.tsx';
import { trpc } from '../../lib/trpc.ts';
import { ago, fmtDate } from '../../lib/format.ts';
import { errorText } from '../../lib/errors.ts';
import { t, tn } from '../../lib/i18n.ts';
import { columnTitle } from './lists.ts';

// Раздел «Списки» (пакетные операции): свои и доступные списки — как списки досье и расследований.

export function ListsPage() {
  const search = useSearch({ from: '/lists' });
  const scope = rememberedScope('lists', search.scope, ['all', 'mine', 'shared'] as const, 'mine');
  const navigate = useNavigate({ from: '/lists' });
  const [title, setTitle] = useState('');
  const [tagIds, setTagIds] = useState<string[]>([]);
  const list = trpc.lists.list.useQuery(
    { scope, title: title.trim() || undefined, tagIds: tagIds.length ? tagIds : undefined },
    { placeholderData: (p) => p },
  );
  const [creating, setCreating] = useState(false);
  const [view, setView] = useListView('lists');

  return (
    <div className="space-y-6 pt-2.5 pb-6 pl-6 pr-[30px]">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold">{t('Списки')}</h1>
          <p className="mt-1 text-sm text-dim">{t('Таблицы из одной или нескольких колонок — ФИО, ИНН, телефоны и другие атрибуты — для пакетной обработки.')}</p>
        </div>
        <Button variant="primary" onClick={() => setCreating(true)}><Plus size={16} /> {t('Новый список')}</Button>
      </header>

      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          value={scope}
          onChange={(s) => void navigate({ search: { scope: s } })}
          options={[{ value: 'all', label: t('Все') }, { value: 'mine', label: t('Мои') }, { value: 'shared', label: t('Доступные мне') }]}
        />
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('Название содержит…')} className="max-w-sm" />
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-dim">{t('Теги содержат:')}</span>
          <TagFilter value={tagIds} onChange={setTagIds} />
        </div>
        {list.isFetching && <Spinner />}
        <div className="ml-auto"><ViewToggle value={view} onChange={setView} /></div>
      </div>

      {list.error && <Empty>{errorText(list.error)}</Empty>}
      {list.data?.length === 0 && <Empty>{t('Нет списков')}</Empty>}

      {view === 'table' && !!list.data?.length && (
        <div className={tableCls.wrap}>
          <table className={tableCls.table}>
            <thead>
              <tr>
                <th className={tableCls.th}>{t('Название')}</th>
                <th className={tableCls.th}>{t('Теги')}</th>
                <th className={tableCls.th}>{t('Колонки')}</th>
                <th className={`${tableCls.th} text-right`}>{t('Строк')}</th>
                <th className={tableCls.th}>{t('Доступ')}</th>
                <th className={tableCls.th}>{t('Изменено')}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((l) => (
                <tr key={l.id} className={tableCls.tr} onClick={() => void navigate({ to: '/lists/$id', params: { id: l.id } })}>
                  <td className={tableCls.td}>
                    <div className="flex items-center gap-2.5">
                      <Table2 size={16} className="shrink-0 text-mint" />
                      <Link to="/lists/$id" params={{ id: l.id }} onClick={(e) => e.stopPropagation()} className="font-semibold hover:text-mint">{l.title}</Link>
                    </div>
                  </td>
                  <td className={tableCls.td}><TagList tags={l.tags} /></td>
                  <td className={tableCls.td}><ColumnChips columns={l.columns} /></td>
                  <td className={`${tableCls.td} text-right font-mono text-xs text-dim`}>{l.rowCount}</td>
                  <td className={tableCls.td}>
                    <span className="flex items-center gap-1.5">
                      <VisibilityTag v={l.visibility} />
                      {l.role !== 'owner' && <Tag>{l.role === 'editor' ? t('правка') : t('чтение')}</Tag>}
                    </span>
                  </td>
                  <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs text-mute`} title={fmtDate(l.updatedAt, true)}>{ago(l.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {view === 'grid' && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {list.data?.map((l, i) => (
            <Link
              key={l.id}
              to="/lists/$id"
              params={{ id: l.id }}
              className="group animate-fade-up rounded-2xl border border-line bg-gradient-to-b from-mint/[0.04] to-transparent p-5 transition hover:-translate-y-0.5 hover:border-mint/50 hover:shadow-glow-sm"
              style={{ animationDelay: `${i * 40}ms` }}
            >
              <div className="mb-3 flex items-center justify-between">
                <Table2 size={20} className="text-mint" />
                <span className="flex gap-1.5">
                  {l.role !== 'owner' && <Tag>{l.role === 'editor' ? t('правка') : t('чтение')}</Tag>}
                  <VisibilityTag v={l.visibility} />
                </span>
              </div>
              <div className="text-lg font-bold leading-snug group-hover:text-mint">{l.title}</div>
              <TagList tags={l.tags} className="mt-2" />
              <ColumnChips columns={l.columns} className="mt-3" />
              <div className="mt-4 flex gap-4 font-mono text-[11px] text-mute">
                <span><b className="text-dim">{l.rowCount}</b> {tn(l.rowCount, 'строка|строки|строк')}</span>
                <span><b className="text-dim">{l.columns.length}</b> {tn(l.columns.length, 'колонка|колонки|колонок')}</span>
                <span className="ml-auto">{ago(l.updatedAt)}</span>
              </div>
            </Link>
          ))}
        </div>
      )}

      <CreateDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}

/** Колонки списка одной строкой: из чего он состоит, видно не открывая. */
function ColumnChips({ columns, className }: { columns: ListColumn[]; className?: string }) {
  if (!columns.length) return <div className={`font-mono text-[11px] text-mute ${className ?? ''}`}>{t('структура не задана')}</div>;
  const shown = columns.slice(0, 6);
  return (
    <div className={`flex flex-wrap gap-1 ${className ?? ''}`}>
      {shown.map((c) => (
        <span key={c.id} className="rounded-sm border border-line-soft px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-dim">{columnTitle(c)}</span>
      ))}
      {columns.length > shown.length && <span className="px-1 py-0.5 font-mono text-[10px] text-mute">+{columns.length - shown.length}</span>}
    </div>
  );
}

function CreateDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const create = trpc.lists.create.useMutation({
    onSuccess: (l) => {
      onOpenChange(false);
      setTitle('');
      setDesc('');
      // У нового списка колонок нет — открывается вкладка «Структура».
      void navigate({ to: '/lists/$id', params: { id: l.id } });
    },
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('Новый список')} wide>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); create.mutate({ title, descriptionMd: desc }); }}>
        <Field label={t('Название')}><Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label={t('Описание')}><MarkdownEditor value={desc} onChange={setDesc} placeholder={t('Что это за список, откуда данные…')} /></Field>
        {create.error && <div className="font-mono text-xs text-danger">{errorText(create.error)}</div>}
        <div className="flex justify-end"><Button type="submit" variant="primary" disabled={!title.trim()}>{t('Создать')}</Button></div>
      </form>
    </Dialog>
  );
}
