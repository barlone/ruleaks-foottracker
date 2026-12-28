import { useState } from 'react';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import clsx from 'clsx';
import { LIST_PINDEX } from '@ft/shared';
import { ArrowLeft, Columns3, Pencil, Rows3, Wand2 } from 'lucide-react';
import { ChangedNote, MarkdownEditor, MarkdownView } from '../../components/Markdown.tsx';
import { ObjectActions } from '../../components/ObjectActions.tsx';
import { ShareDialog, VisibilityTag } from '../../components/Sharing.tsx';
import { TagsBar } from '../../components/Tags.tsx';
import { Button, Empty, Input, Spinner, Tag } from '../../components/ui.tsx';
import { trpc } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { fmtDate } from '../../lib/format.ts';
import { toast } from '../../lib/toast.ts';
import { download } from '../../lib/download.ts';
import { t } from '../../lib/i18n.ts';
import { DataTab } from './DataTab.tsx';
import { ImportXlsxDialog } from './ImportXlsxDialog.tsx';
import { OperationsTab } from './OperationsTab.tsx';
import { useListQuery, useRowQueue } from './rowQueue.ts';
import { useListFillRefresh } from './useListFill.ts';
import { usePindexListRefresh } from './usePindexList.ts';
import { StructureTab } from './StructureTab.tsx';
import { draftDirty, listPlace, type ListData, type ListDraft } from './lists.ts';

// Страница списка: шапка, как у расследования (доступ, название, теги, описание), и вкладки
// «Структура» (колонки и их типы), «Данные» (таблица) и «Операции» (действия над всеми строками).

const TABS = [
  { id: 'structure', label: 'Структура', icon: Columns3 },
  { id: 'data', label: 'Данные', icon: Rows3 },
  { id: 'operations', label: 'Операции', icon: Wand2 },
] as const;

export function ListPage() {
  const { id } = useParams({ from: '/lists/$id' });
  const search = useSearch({ from: '/lists/$id' });
  const navigate = useNavigate({ from: '/lists/$id' });
  const me = trpc.auth.me.useQuery();
  const queue = useRowQueue(id);
  const q = useListQuery(id);

  const onDone = {
    // Свойства и доступ строк не меняют: строки остаются те, что в кэше. Ответ сервера затёр бы строки, которые уже
    // показаны, но ещё стоят в очереди на отправку (rowQueue.ts).
    onSuccess: (l: ListData) => queue.patch((prev) => ({ ...l, rows: prev.rows })),
    onError: (e: unknown) => {
      toast(errorText(e), 'error');
      queue.reload();
    },
  };
  const update = trpc.lists.update.useMutation(onDone);
  const setVisibility = trpc.lists.setVisibility.useMutation(onDone);
  const share = trpc.lists.share.useMutation(onDone);
  const unshare = trpc.lists.unshare.useMutation(onDone);
  const remove = trpc.lists.remove.useMutation({ onSuccess: () => navigate({ to: '/lists' }) });
  const exportXlsx = trpc.lists.exportXlsx.useMutation({
    onSuccess: (r) => {
      download(r.fileName, r.data, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      toast(t('Файл «{name}» сохранён', { name: r.fileName }));
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const [sharing, setSharing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editTitle, setEditTitle] = useState<string | null>(null);
  /** base — описание на момент открытия редактора: изменилось — перед сохранением предупреждаем. */
  const [editDesc, setEditDesc] = useState<{ text: string; base: string } | null>(null);
  const [showDesc, setShowDesc] = useState(false);
  /** Несохранённая структура (StructureTab): живёт здесь, чтобы переключение вкладок её не теряло. */
  const [draft, setDraft] = useState<ListDraft | null>(null);

  /** Отмеченные строки (чекбоксы «Данных»): живут здесь, их берёт операция «Заливка цветом по условию». */
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());

  usePindexListRefresh(id, q.data?.rows.length ?? 0, !!q.data && q.data.role !== 'viewer' && q.data.columns.some((c) => c.type === LIST_PINDEX));

  useListFillRefresh(id, q.data?.rows.length ?? 0, !!q.data && q.data.role !== 'viewer' && q.data.columns.some((c) => c.type === 'tgids'));

  if (q.isLoading) return <div className="grid h-64 place-items-center"><Spinner /></div>;
  if (q.error || !q.data) return <div className="p-6"><Empty>{errorText(q.error)}</Empty></div>;
  const list = q.data;
  const editable = list.role !== 'viewer' && !!me.data?.access.active;
  // Без колонок показывать в «Данных» нечего — открывается «Структура».
  const tab = search.tab ?? (list.columns.length ? 'data' : 'structure');

  return (
    <div className="text-plus-1 flex h-full flex-col">
      <header className="border-b border-line bg-panel/60 pb-0 pl-6 pr-[30px] pt-2.5 backdrop-blur">
        <div className="mb-2 flex items-center justify-between gap-4">
          <Link to="/lists" className="inline-flex items-center gap-1.5 font-mono text-xs text-mute hover:text-mint">
            <ArrowLeft size={13} /> {t('все списки')}
          </Link>
          <ObjectActions
            kind="list"
            size="sm"
            title={list.title}
            isOwner={list.role === 'owner'}
            onShare={() => setSharing(true)}
            onDelete={() => remove.mutate({ id })}
            onExportXlsx={() => exportXlsx.mutate({ id, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })}
            exporting={exportXlsx.isPending}
            onImport={editable ? () => setImporting(true) : undefined}
          />
        </div>
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <VisibilityTag v={list.visibility} />
            {list.role !== 'owner' && <Tag>{list.role === 'editor' ? t('вы можете править') : t('только чтение')}</Tag>}
            <span className="font-mono text-[11px] text-mute">{t('v{v} · изменено {date}', { v: list.version, date: fmtDate(list.updatedAt, true) })}</span>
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
                if (!update.isPending) update.mutate({ id, version: list.version, patch: { title: editTitle } }, { onSuccess: () => setEditTitle(null) });
              }}
            >
              <Input autoFocus value={editTitle} onChange={(e) => setEditTitle(e.target.value)} onBlur={() => setEditTitle(null)} className="text-2xl! font-extrabold" />
            </form>
          ) : (
            <h1 className="group flex items-center gap-2 text-2xl font-extrabold tracking-tight">
              {list.title}
              {editable && (
                <button onClick={() => setEditTitle(list.title)} title={t('Изменить название')} className="cursor-pointer text-mute opacity-0 transition hover:text-mint group-hover:opacity-100">
                  <Pencil size={16} />
                </button>
              )}
            </h1>
          )}
          <TagsBar
            tags={list.tags}
            editable={editable}
            busy={update.isPending}
            onChange={(tagIds) => update.mutate({ id, version: list.version, patch: { tagIds } })}
          />
        </div>

        {showDesc && (
          <div className="mt-[0.6rem] rounded-xl border border-line-soft p-[0.8rem]">
            {editDesc !== null ? (
              <div className="space-y-2">
                <MarkdownEditor value={editDesc.text} onChange={(text) => setEditDesc((prev) => prev && { ...prev, text })} autoFocus />
                {list.descriptionMd !== editDesc.base && <ChangedNote current={list.descriptionMd} />}
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setEditDesc(null)}>{t('Отмена')}</Button>
                  <Button size="sm" variant="primary" disabled={update.isPending} onClick={() => update.mutate({ id, version: list.version, patch: { descriptionMd: editDesc.text } }, { onSuccess: () => setEditDesc(null) })}>{list.descriptionMd !== editDesc.base ? t('Заменить чужую правку') : t('Сохранить')}</Button>
                </div>
              </div>
            ) : (
              <div className="flex gap-3">
                {list.descriptionMd ? <MarkdownView source={list.descriptionMd} className="flex-1" /> : <span className="flex-1 font-mono text-xs text-mute">{t('Описания нет')}</span>}
                {editable && <button onClick={() => setEditDesc({ text: list.descriptionMd, base: list.descriptionMd })} className="cursor-pointer self-start text-mute hover:text-mint"><Pencil size={14} /></button>}
              </div>
            )}
          </div>
        )}

        <nav className="mt-3 flex gap-1">
          {TABS.map(({ id: tabId, label, icon: Icon }) => (
            <button
              key={tabId}
              onClick={() => void navigate({ search: { tab: tabId } })}
              className={clsx(
                'flex cursor-pointer items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-semibold transition',
                tab === tabId ? 'border-mint text-mint' : 'border-transparent text-dim hover:text-text',
              )}
            >
              <Icon size={15} /> {t(label)}
              {tabId !== 'operations' && <span className="font-mono text-[10px] text-mute">{tabId === 'structure' ? list.columns.length : list.rows.length}</span>}
              {tabId === 'structure' && editable && draftDirty(draft, list.columns) && (
                <span title={t('Структура изменена, но не сохранена')} className="size-1.5 rounded-full bg-warn" />
              )}
            </button>
          ))}
        </nav>
      </header>

      <div className="min-h-0 flex-1">
        {tab === 'structure' && <StructureTab list={list} editable={editable} draft={draft} onDraft={setDraft} onOpenData={() => void navigate({ search: { tab: 'data' } })} />}
        {tab === 'data' && <DataTab
          list={list}
          editable={editable}
          canSearch={!!me.data?.access.active}
          place={listPlace(search)}
          checked={checked}
          onChecked={setChecked}
          onSearch={async (q, place) => {
            // Место запоминается и в самой записи истории: кнопка «Назад» браузера возвращает туда же, что и ссылка.
            await navigate({ search: { tab: 'data', ...place }, replace: true });
            if ('tgUser' in q) void navigate({ to: '/search/telegram', search: { mode: 'comments', q: q.tgUser, list: id, ...place } });
            else void navigate({ to: '/search', search: { kind: q.kind, q: q.value, list: id, ...place } });
          }}
          onOpenStructure={() => void navigate({ search: { tab: 'structure' } })} />}
        {tab === 'operations' && <OperationsTab list={list} editable={editable} checked={checked} />}
      </div>

      {importing && (
        <ImportXlsxDialog
          list={list}
          onClose={() => setImporting(false)}
          onDone={() => {
            setImporting(false);
            void navigate({ search: { tab: 'data' } });
          }}
        />
      )}

      <ShareDialog
        key={id} id={id} kind="list"
        open={sharing}
        onOpenChange={setSharing}
        visibility={list.visibility}
        shares={list.shares}
        publicToken={list.publicToken}
        onVisibility={(v) => setVisibility.mutate({ id, version: list.version, visibility: v })}
        onShare={(target, recipientId, role) => share.mutate({ id, target, recipientId, role })}
        onUnshare={(userId) => unshare.mutate({ id, userId })}
        error={share.error ? errorText(share.error) : null}
      />
    </div>
  );
}
