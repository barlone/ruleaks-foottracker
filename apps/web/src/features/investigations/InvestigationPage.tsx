import { lazy, Suspense, useState } from 'react';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import clsx from 'clsx';
import { ArrowLeft, Lightbulb, ListChecks, Network, Pencil } from 'lucide-react';
import { ChangedNote, MarkdownEditor, MarkdownView } from '../../components/Markdown.tsx';
import { ExportDialog } from '../../components/ExportDialog.tsx';
import { ObjectActions } from '../../components/ObjectActions.tsx';
import { ShareDialog, VisibilityTag } from '../../components/Sharing.tsx';
import { TagsBar } from '../../components/Tags.tsx';
import { Button, Empty, Input, Spinner, Tag } from '../../components/ui.tsx';
import { trpc } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { fmtDate } from '../../lib/format.ts';
import { toast } from '../../lib/toast.ts';
import { t } from '../../lib/i18n.ts';
import { FactsPanel } from './FactsPanel.tsx';
import { HypothesesPanel } from './HypothesesPanel.tsx';

const GraphEditor = lazy(() => import('./GraphEditor.tsx').then((m) => ({ default: m.GraphEditor })));

const TABS = [
  { id: 'graph', label: 'Связи', icon: Network },
  { id: 'facts', label: 'Факты', icon: ListChecks },
  { id: 'hypotheses', label: 'Гипотезы', icon: Lightbulb },
] as const;

export function InvestigationPage() {
  const { id } = useParams({ from: '/investigations/$id' });
  const { tab = 'graph', focus, full: fullParam } = useSearch({ from: '/investigations/$id' });
  // Во весь экран бывает только редактор связей: шапка и вкладки скрыты, боковое меню убирает AppShell.
  const full = !!fullParam && tab === 'graph';
  const navigate = useNavigate({ from: '/investigations/$id' });
  const me = trpc.auth.me.useQuery();
  const utils = trpc.useUtils();
  const q = trpc.investigations.get.useQuery({ id });

  const onDone = {
    onSuccess: (inv: NonNullable<typeof q.data>) => utils.investigations.get.setData({ id }, inv),
    onError: (e: unknown) => {
      toast(errorText(e), 'error');
      void utils.investigations.get.invalidate({ id });
    },
  };
  const update = trpc.investigations.update.useMutation(onDone);
  const setVisibility = trpc.investigations.setVisibility.useMutation(onDone);
  const share = trpc.investigations.share.useMutation(onDone);
  const unshare = trpc.investigations.unshare.useMutation(onDone);
  const remove = trpc.investigations.remove.useMutation({ onSuccess: () => navigate({ to: '/investigations' }) });
  const [sharing, setSharing] = useState(false);
  const [exporting, setExporting] = useState<'file' | 'pdf' | null>(null);
  const [editTitle, setEditTitle] = useState<string | null>(null);
  /** base — описание на момент открытия редактора: изменилось — перед сохранением предупреждаем. */
  const [editDesc, setEditDesc] = useState<{ text: string; base: string } | null>(null);
  const [showDesc, setShowDesc] = useState(false);

  if (q.isLoading) return <div className="grid h-64 place-items-center"><Spinner /></div>;
  if (q.error || !q.data) return <div className="p-6"><Empty>{errorText(q.error)}</Empty></div>;
  const inv = q.data;
  const editable = inv.role !== 'viewer' && !!me.data?.access.active;

  return (
    <div className="text-plus-1 flex h-full flex-col">
      {/* hidden, а не удаление: редактор остаётся на своём месте в дереве и не теряет состояние. */}
      <header className={clsx('border-b border-line bg-panel/60 pb-0 pl-6 pr-[30px] pt-2.5 backdrop-blur', full && 'hidden')}>
        {/* «Все расследования» и кнопки (экспорт, доступ, удаление) — одной строкой над заголовком. */}
        <div className="mb-2 flex items-center justify-between gap-4">
          {me.data ? (
            <Link to="/investigations" className="inline-flex items-center gap-1.5 font-mono text-xs text-mute hover:text-mint">
              <ArrowLeft size={13} /> {t('все расследования')}
            </Link>
          ) : <span />}
          <ObjectActions
            kind="investigation"
            size="sm"
            title={inv.title}
            isOwner={inv.role === 'owner'}
            onShare={() => setSharing(true)}
            onDelete={() => remove.mutate({ id })}
            // Публичное расследование без входа экспортировать нельзя.
            onExportFile={me.data ? () => setExporting('file') : undefined}
            onExportPdf={me.data ? () => setExporting('pdf') : undefined}
          />
        </div>
        {/* Как в шапке досье: метки, название с карандашом, теги. */}
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <VisibilityTag v={inv.visibility} />
            {inv.role !== 'owner' && <Tag>{inv.role === 'editor' ? t('вы можете править') : t('только чтение')}</Tag>}
            <span className="font-mono text-[11px] text-mute">{t('v{v} · изменено {date}', { v: inv.version, date: fmtDate(inv.updatedAt, true) })}</span>
            <button onClick={() => setShowDesc((v) => !v)} className="cursor-pointer font-mono text-[11px] text-mute hover:text-mint">
              {showDesc ? t('скрыть описание') : t('показать описание')}
            </button>
          </div>
          {editTitle !== null ? (
            <form
              className="max-w-3xl"
              onSubmit={(e) => {
                e.preventDefault();
                if (!editTitle.trim()) return setEditTitle(null);
                // Поле закрывается, когда название записано: при отказе сервера набранное остаётся.
                if (!update.isPending) update.mutate({ id, version: inv.version, patch: { title: editTitle } }, { onSuccess: () => setEditTitle(null) });
              }}
            >
              <Input autoFocus value={editTitle} onChange={(e) => setEditTitle(e.target.value)} onBlur={() => setEditTitle(null)} className="text-2xl! font-extrabold" />
            </form>
          ) : (
            <h1 className="group flex items-center gap-2 text-2xl font-extrabold tracking-tight">
              {inv.title}
              {editable && (
                <button onClick={() => setEditTitle(inv.title)} title={t('Изменить название')} className="cursor-pointer text-mute opacity-0 transition hover:text-mint group-hover:opacity-100">
                  <Pencil size={16} />
                </button>
              )}
            </h1>
          )}
          <TagsBar
            tags={inv.tags}
            editable={editable}
            busy={update.isPending}
            onChange={(tagIds) => update.mutate({ id, version: inv.version, patch: { tagIds } })}
          />
        </div>

        {showDesc && (
          <div className="mt-[0.6rem] rounded-xl border border-line-soft p-[0.8rem]">
            {editDesc !== null ? (
              <div className="space-y-2">
                <MarkdownEditor value={editDesc.text} onChange={(text) => setEditDesc((prev) => prev && { ...prev, text })} autoFocus />
                {inv.descriptionMd !== editDesc.base && <ChangedNote current={inv.descriptionMd} />}
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setEditDesc(null)}>{t('Отмена')}</Button>
                  <Button size="sm" variant="primary" disabled={update.isPending} onClick={() => update.mutate({ id, version: inv.version, patch: { descriptionMd: editDesc.text } }, { onSuccess: () => setEditDesc(null) })}>{inv.descriptionMd !== editDesc.base ? t('Заменить чужую правку') : t('Сохранить')}</Button>
                </div>
              </div>
            ) : (
              <div className="flex gap-3">
                <MarkdownView source={inv.descriptionMd} className="flex-1" />
                {editable && <button onClick={() => setEditDesc({ text: inv.descriptionMd, base: inv.descriptionMd })} className="cursor-pointer self-start text-mute hover:text-mint"><Pencil size={14} /></button>}
              </div>
            )}
          </div>
        )}

        <nav className="mt-3 flex gap-1">
          {TABS.map(({ id: tabId, label, icon: Icon }) => {
            const count = tabId === 'graph' ? inv.nodes.length : tabId === 'facts' ? inv.facts.length : inv.hypotheses.length;
            return (
              <button
                key={tabId}
                onClick={() => void navigate({ search: { tab: tabId } })}
                className={clsx(
                  'flex cursor-pointer items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-semibold transition',
                  tab === tabId ?'border-mint text-mint' : 'border-transparent text-dim hover:text-text',
                )}
              >
                <Icon size={15} /> {t(label)}
                <span className="font-mono text-[10px] text-mute">{count}</span>
              </button>
            );
          })}
        </nav>
      </header>

      <div className="min-h-0 flex-1">
        {tab === 'graph' && (
          <Suspense fallback={<div className="grid h-full place-items-center"><Spinner /></div>}>
            <GraphEditor investigationId={id} version={inv.version} nodes={inv.nodes} edges={inv.edges} facts={inv.facts} editable={editable} focus={focus}
              fullscreen={full}
              // Вход — новой записью истории (кнопка «Назад» возвращает), выход — заменой.
              onFullscreen={(v) => void navigate({ search: (prev) => ({ ...prev, full: v || undefined }), replace: !v })}
            />
          </Suspense>
        )}
        {tab === 'facts' && <FactsPanel inv={inv} editable={editable} />}
        {tab === 'hypotheses' && <HypothesesPanel inv={inv} editable={editable} />}
      </div>

      <ShareDialog
        key={id} id={id} kind="investigation"
        open={sharing}
        onOpenChange={setSharing}
        visibility={inv.visibility}
        shares={inv.shares}
        allowPublic
        onVisibility={(v) => setVisibility.mutate({ id, version: inv.version, visibility: v })}
        onShare={(target, recipientId, role) => share.mutate({ id, target, recipientId, role })}
        onUnshare={(userId) => unshare.mutate({ id, userId })}
        error={share.error ? errorText(share.error) : null}
      />
      {me.data && (
        <ExportDialog kind="investigation" format={exporting ?? 'file'} id={id} open={!!exporting} onOpenChange={(v) => !v && setExporting(null)} />
      )}
    </div>
  );
}
