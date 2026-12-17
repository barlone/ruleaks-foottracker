import { useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { FileUp, Plus, User, Users } from 'lucide-react';
import { ImportDialog } from '../../components/ImportDialog.tsx';
import { VisibilityTag } from '../../components/Sharing.tsx';
import { ViewToggle } from '../../components/ListView.tsx';
import { rememberedScope, tableCls, useListView } from '../../lib/listView.ts';
import { TagFilter, TagList } from '../../components/Tags.tsx';
import { Button, Dialog, Empty, Field, Input, Segmented, Spinner, Tag, WarnNote } from '../../components/ui.tsx';
import { DOSSIERS_SHOWN } from '@ft/shared';
import { trpc } from '../../lib/trpc.ts';
import { ago, fmtDate } from '../../lib/format.ts';
import { errorText } from '../../lib/errors.ts';
import { t, tn } from '../../lib/i18n.ts';

export function DossiersPage() {
  const search = useSearch({ from: '/dossiers' });
  const scope = rememberedScope('dossiers', search.scope, ['all', 'mine', 'shared'] as const, 'mine');
  const navigate = useNavigate({ from: '/dossiers' });
  const [title, setTitle] = useState('');
  const [tagIds, setTagIds] = useState<string[]>([]);
  const list = trpc.dossiers.list.useQuery(
    { scope, title: title.trim() || undefined, tagIds: tagIds.length ? tagIds : undefined },
    { placeholderData: (p) => p },
  );
  const shown = list.data?.slice(0, DOSSIERS_SHOWN);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [view, setView] = useListView('dossiers');
  // Сервер отдаёт список по названию — в обоих видах порядок один.

  return (
    <div className="space-y-6 pt-2.5 pb-6 pl-6 pr-[30px]">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold">{t('Досье')}</h1>
          <p className="mt-1 text-sm text-dim">{t('Личности и группы: атрибуты, ссылки на соцсети, медиа, заметки и снимки поиска.')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button onClick={() => setImporting(true)} title={t('Досье или расследование из файла экспорта')}><FileUp size={16} /> {t('Импорт')}</Button>
          <Button variant="primary" onClick={() => setCreating(true)}><Plus size={16} /> {t('Новое досье')}</Button>
        </div>
      </header>
      <ImportDialog open={importing} onOpenChange={setImporting} />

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

      {list.data?.length === 0 && <Empty>{scope === 'shared' ? t('С вами ещё ничем не поделились') : t('Досье пока нет')}</Empty>}

      {!!list.data && list.data.length > DOSSIERS_SHOWN && <WarnNote>{t('Показаны первые {n} досье по алфавиту — остальные найдите по названию или тегам', { n: DOSSIERS_SHOWN })}</WarnNote>}

      {view === 'table' && !!shown?.length && (
        <div className={tableCls.wrap}>
          <table className={tableCls.table}>
            <thead>
              <tr>
                <th className={tableCls.th}>{t('Название')}</th>
                <th className={tableCls.th}>{t('Вид')}</th>
                <th className={tableCls.th}>{t('Теги')}</th>
                <th className={`${tableCls.th} text-right`}>{t('Элем.')}</th>
                <th className={tableCls.th}>{t('Доступ')}</th>
                <th className={tableCls.th}>{t('Изменено')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((d) => (
                <tr key={d.id} className={tableCls.tr} onClick={() => void navigate({ to: '/dossiers/$id', params: { id: d.id } })}>
                  <td className={tableCls.td}>
                    <div className="flex items-center gap-2.5">
                      <span className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-full border border-line bg-bg-soft text-mint/40">
                        {d.coverMediaUrl ? <img src={d.coverMediaUrl} alt="" className="size-full object-cover" /> : d.kind === 'group' ? <Users size={15} /> : <User size={15} />}
                      </span>
                      <Link to="/dossiers/$id" params={{ id: d.id }} onClick={(e) => e.stopPropagation()} className="font-semibold hover:text-mint">{d.title}</Link>
                    </div>
                  </td>
                  <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs text-dim`}>{d.kind === 'group' ? t('группа') : t('персона')}</td>
                  <td className={tableCls.td}><TagList tags={d.tags} /></td>
                  <td className={`${tableCls.td} text-right font-mono text-xs text-dim`}>{d.itemCount}</td>
                  <td className={tableCls.td}>
                    <span className="flex items-center gap-1.5">
                      <VisibilityTag v={d.visibility} />
                      {d.role !== 'owner' && <Tag>{d.role === 'editor' ? t('правка') : t('чтение')}</Tag>}
                    </span>
                  </td>
                  <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs text-mute`} title={fmtDate(d.updatedAt, true)}>{ago(d.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {view === 'grid' && (
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
        {shown?.map((d, i) => (
          <Link
            key={d.id}
            to="/dossiers/$id"
            params={{ id: d.id }}
            className="group animate-fade-up overflow-hidden rounded-2xl border border-line bg-panel transition hover:-translate-y-0.5 hover:border-mint/50 hover:shadow-glow-sm"
            style={{ animationDelay: `${i * 40}ms` }}
          >
            <div className="relative aspect-[4/3] bg-bg-soft">
              {d.coverMediaUrl ? (
                <img src={d.coverMediaUrl} alt="" className="size-full object-cover opacity-90 transition group-hover:opacity-100" />
              ) : (
                <div className="grid size-full place-items-center text-mint/30">
                  {d.kind === 'group' ? <Users size={56} /> : <User size={56} />}
                </div>
              )}
              <div className="absolute left-3 top-3 flex gap-1.5">
                <Tag tone="dim" className="bg-bg/70">{d.kind === 'group' ? t('группа') : t('персона')}</Tag>
                {d.role !== 'owner' && <Tag className="bg-bg/70">{d.role === 'editor' ? t('правка') : t('чтение')}</Tag>}
              </div>
            </div>
            <div className="space-y-2 p-4">
              <div className="font-bold leading-snug group-hover:text-mint">{d.title}</div>
              <TagList tags={d.tags} />
              <div className="flex items-center justify-between font-mono text-[11px] text-mute">
                <span>{tn(d.itemCount, '{n} элем.')} · {ago(d.updatedAt)}</span>
                <VisibilityTag v={d.visibility} />
              </div>
            </div>
          </Link>
        ))}
      </div>
      )}

      <CreateDossierDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}

function CreateDossierDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const navigate = useNavigate();
  const [kind, setKind] = useState<'person' | 'group'>('person');
  const [title, setTitle] = useState('');
  const create = trpc.dossiers.create.useMutation({
    onSuccess: (d) => {
      onOpenChange(false);
      void navigate({ to: '/dossiers/$id', params: { id: d.id } });
    },
  });
  return (
    <Dialog guard open={open} onOpenChange={onOpenChange} title={t('Новое досье')}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate({ kind, title, summaryMd: '' });
        }}
      >
        <Segmented value={kind} onChange={setKind} options={[{ value: 'person', label: t('Персона') }, { value: 'group', label: t('Группа лиц') }]} />
        <Field label={t('Название')}>
          <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={kind === 'person' ? t('Фамилия Имя Отчество') : t('Название группы')} />
        </Field>
        {create.error && <div className="font-mono text-xs text-danger">{errorText(create.error)}</div>}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={!title.trim() || create.isPending}>{t('Создать')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
