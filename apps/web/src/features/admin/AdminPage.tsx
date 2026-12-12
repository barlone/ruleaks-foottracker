import clsx from 'clsx';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { Bug, HardDrive, KeyRound, Search, Send, X } from 'lucide-react';
import { ADMIN_MESSAGE_MAX, ADMIN_MESSAGE_USERS_MAX } from '@ft/shared';
import { Button, Dialog, Empty, Input, Spinner, Tag, Textarea } from '../../components/ui.tsx';
import { toast } from '../../lib/toast.ts';
import { tableCls } from '../../lib/listView.ts';
import { trpc } from '../../lib/trpc.ts';
import { ago, fmtDate } from '../../lib/format.ts';
import { errorText } from '../../lib/errors.ts';
import { t, tn } from '../../lib/i18n.ts';
import { VkTokens } from './VkTokens.tsx';
import { ArchiveStore } from './ArchiveStore.tsx';

// Раздел администратора (users.admin). Открывается надписью версии внизу боковой панели. Два раздела рядом в
// заголовке: «Система» (возможности; первая — таблица последней активности пользователей, user_activity) и
// «Настройки» с вкладками (первая — нативные токены API VK). Раздел и вкладка — в адресе (?section=&tab=).

const SECTIONS = [
  { id: 'system', label: 'Система', hint: 'Системные возможности — раздел администратора.' },
  { id: 'settings', label: 'Настройки', hint: 'Системные настройки — раздел администратора.' },
] as const;

const SETTINGS_TABS = [
  { id: 'vk-tokens', label: 'Нативные токены API VK', icon: KeyRound },
  // Только при включённой службе архивации ([config] site-archive).
  { id: 'archive-store', label: 'Хранилище файлов', icon: HardDrive },
] as const;

/** Пользователь «сейчас на сайте»: его вкладка обращалась к серверу в последние минуты. */
const ONLINE_MS = 5 * 60_000;

export function AdminPage() {
  const config = trpc.admin.config.useQuery(undefined, { staleTime: Infinity });
  const search = useSearch({ from: '/admin' });
  const navigate = useNavigate({ from: '/admin' });
  const section = search.section ?? 'system';
  const tab = search.tab ?? 'vk-tokens';

  if (config.isLoading) return <div className="grid h-full place-items-center"><Spinner className="size-6" /></div>;
  return (
    <div className="space-y-6 pt-2.5 pb-6 pl-6 pr-[30px]">
      <header>
        {/* Разделы — рядом, как заголовки страницы: текущий ярче. */}
        <div className="flex flex-wrap items-baseline gap-x-7 gap-y-1">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => void navigate({ search: s.id === 'system' ? {} : { section: s.id } })}
              className={clsx('cursor-pointer text-2xl font-extrabold transition', section === s.id ? 'text-text' : 'text-mute hover:text-dim')}
            >
              {section === s.id ? <h1>{t(s.label)}</h1> : t(s.label)}
            </button>
          ))}
        </div>
        <p className="mt-1 text-sm text-dim">{t(SECTIONS.find((s) => s.id === section)!.hint)}</p>
      </header>
      {config.error && <Empty>{errorText(config.error)}</Empty>}
      {config.data === null && <Empty>{t('Раздел доступен только администратору.')}</Empty>}
      {config.data && section === 'system' && <Activity enabled={config.data.activity} messaging={config.data.messaging} />}
      {config.data && section === 'settings' && (
        <>
          <nav className="flex gap-1 border-b border-line">
            {SETTINGS_TABS.filter((x) => x.id !== 'archive-store' || config.data?.archiveStore).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => void navigate({ search: { section: 'settings', tab: id } })}
                className={clsx(
                  '-mb-px flex cursor-pointer items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-semibold transition',
                  tab === id ? 'border-mint text-mint' : 'border-transparent text-dim hover:text-text',
                )}
              >
                <Icon size={15} /> {t(label)}
              </button>
            ))}
          </nav>
          {tab === 'vk-tokens' && <VkTokens />}
          {tab === 'archive-store' && config.data.archiveStore && <ArchiveStore />}
        </>
      )}
    </div>
  );
}

function Activity({ enabled, messaging }: { enabled: boolean; messaging: boolean }) {
  // Таблица обновляется сама, пока раздел открыт и вкладка на виду.
  const list = trpc.admin.activity.useQuery(undefined, { enabled, refetchInterval: 10_000 });
  // Поиск пользователя по выданному ему токену: найденные остаются в таблице одни, пока поиск не сброшен.
  // Токен уходит на сервер мутацией (не в адрес и не в кеш запросов) и в ответ не возвращается.
  const [token, setToken] = useState('');
  const byToken = trpc.admin.userByToken.useMutation();
  const found = byToken.data?.users ?? null;
  const foundIds = found ? new Set(found.map((u) => u.userId)) : null;
  const allRows = list.data ?? [];
  const rows = foundIds ? allRows.filter((r) => foundIds.has(r.userId)) : allRows;
  const resetToken = () => {
    setToken('');
    byToken.reset();
  };
  // Отмеченные флажками — получатели сообщения через бота. Хранятся id: таблица пересортировывается при обновлении.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [writing, setWriting] = useState(false);
  const chosen = rows.filter((r) => picked.has(r.userId));
  const utils = trpc.useUtils();
  // Подробная диагностика в журнал сервера: у всех отмеченных включена — кнопка выключает, иначе включает.
  const diagOff = chosen.length > 0 && chosen.every((r) => r.diag);
  const setDiag = trpc.admin.setDiag.useMutation({
    onSuccess: (r, input) => {
      toast(input.on ? t('Диагностика включена: {n}', { n: r.changed }) : t('Диагностика выключена: {n}', { n: r.changed }));
      void utils.admin.activity.invalidate();
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const all = rows.length > 0 && chosen.length === rows.length;
  const toggle = (id: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const online = allRows.filter((r) => Date.now() - new Date(r.seenAt).getTime() < ONLINE_MS).length;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 className="text-lg font-bold">{t('Активность пользователей')}</h2>
        {enabled && list.data && (
          <span className="font-mono text-xs text-mute">
            {t('сейчас на сайте: {n}', { n: online })} · {allRows.length} {tn(allRows.length, 'пользователь|пользователя|пользователей')}
          </span>
        )}
        {list.isFetching && <Spinner />}
        {!!allRows.length && (
          <Button
            size="sm"
            className="ml-auto"
            disabled={!chosen.length || setDiag.isPending}
            title={t('Подробная диагностика в журнал сервера для отмеченных пользователей: время каждой операции, отчёты поиска списком, ответы VK')}
            onClick={() => setDiag.mutate({ userIds: chosen.map((r) => r.userId), on: !diagOff })}
          >
            <Bug size={14} /> {diagOff ? t('Выключить диагностику') : t('Включить диагностику')}
          </Button>
        )}
        {messaging && !!allRows.length && (
          <Button size="sm" disabled={!chosen.length || chosen.length > ADMIN_MESSAGE_USERS_MAX} onClick={() => setWriting(true)}>
            <Send size={14} /> {chosen.length ? t('Сообщение отмеченным: {n}', { n: chosen.length }) : t('Сообщение отмеченным')}
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
        <p className="max-w-3xl flex-1 basis-96 text-sm text-dim">
          {t('Последняя операция каждого пользователя: кто работает прямо сейчас. «Был на сайте» — последний запрос открытой вкладки, включая фоновые; «Действие» — последняя операция самого пользователя.')}
        </p>
        {enabled && (
          <form
            className="ml-auto flex w-full max-w-md items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (token.trim()) byToken.mutate({ token });
            }}
          >
            <Input
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                if (byToken.data || byToken.error) byToken.reset();
              }}
              placeholder={t('Токен пользователя')}
              title={t('Найти пользователя по выданному ему токену')}
              autoComplete="off"
              spellCheck={false}
              className="h-9 min-w-0 flex-1 font-mono text-xs"
            />
            <Button type="submit" size="sm" disabled={!token.trim() || byToken.isPending}>
              {byToken.isPending ? <Spinner /> : <Search size={14} />} {t('Найти')}
            </Button>
            {(token || found) && (
              <Button type="button" size="sm" variant="ghost" title={t('Сбросить поиск по токену')} onClick={resetToken}>
                <X size={14} />
              </Button>
            )}
          </form>
        )}
      </div>
      {byToken.error && <Tag tone="danger">{errorText(byToken.error)}</Tag>}
      {found && found.length === 0 && <Tag tone="warn">{t('Этот токен никому не выдан')}</Tag>}
      {found && found.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span className="text-dim">{t('Токен выдан:')}</span>
          {found.map((u) => (
            <span key={u.userId} className="inline-flex items-center gap-2">
              <span className="font-semibold">{u.displayName}</span>
              {u.username && <span className="font-mono text-xs text-mute">@{u.username}</span>}
              <span className="font-mono text-xs text-dim">{u.tgId}</span>
              {!allRows.some((r) => r.userId === u.userId) && <Tag tone="dim">{t('на сайте ещё не был')}</Tag>}
            </span>
          ))}
        </div>
      )}

      {!enabled && <Empty>{t('Активность не ведётся: для неё нужна база данных сайта ([project-db]).')}</Empty>}
      {list.error && <Empty>{errorText(list.error)}</Empty>}
      {enabled && list.data?.length === 0 && !found && <Empty>{t('Пока никого не было')}</Empty>}

      {!!rows.length && (
        <div className={tableCls.wrap}>
          <table className={tableCls.table}>
            <thead>
              <tr>
                {rows.length > 0 && (
                  <th className={`${tableCls.th} w-8`}>
                    <input
                      type="checkbox"
                      checked={all}
                      onChange={() => setPicked(all ? new Set() : new Set(rows.map((r) => r.userId)))}
                      title={all ? t('Снять все отметки') : t('Отметить всех')}
                      className="cursor-pointer accent-[var(--color-mint)]"
                    />
                  </th>
                )}
                <th className={tableCls.th}>{t('Пользователь')}</th>
                <th className={tableCls.th}>Telegram ID</th>
                <th className={tableCls.th}>{t('Был на сайте')}</th>
                <th className={tableCls.th}>{t('Действие')}</th>
                <th className={tableCls.th}>{t('Когда')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const here = Date.now() - new Date(r.seenAt).getTime() < ONLINE_MS;
                return (
                  <tr key={r.userId} className="border-b border-line-soft last:border-0">
                    {rows.length > 0 && (
                      <td className={`${tableCls.td} w-8`}>
                        <input
                          type="checkbox"
                          checked={picked.has(r.userId)}
                          onChange={() => toggle(r.userId)}
                          aria-label={t('Отметить пользователя')}
                          className="cursor-pointer accent-[var(--color-mint)]"
                        />
                      </td>
                    )}
                    <td className={tableCls.td}>
                      <div className="flex items-center gap-2.5">
                        <span
                          title={here ? t('Сейчас на сайте') : undefined}
                          className={clsx('size-2 shrink-0 rounded-full', here ? 'bg-mint shadow-glow-sm' : 'bg-mute/40')}
                        />
                        <span className="font-semibold">{r.displayName}</span>
                        {r.username && <span className="font-mono text-xs text-mute">@{r.username}</span>}
                        {r.diag && <Tag tone="warn" className="whitespace-nowrap">{t('диагностика')}</Tag>}
                      </div>
                    </td>
                    <td className={`${tableCls.td} font-mono text-xs text-dim`}>{r.tgId}</td>
                    <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs ${here ? 'text-mint' : 'text-mute'}`} title={fmtDate(r.seenAt, true)}>{ago(r.seenAt)}</td>
                    <td className={`${tableCls.td} font-mono text-xs`}>{r.operation ?? <span className="text-mute">—</span>}</td>
                    <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs text-mute`} title={fmtDate(r.at, true)}>{r.at ? ago(r.at) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {writing && (
        <MessageDialog
          recipients={chosen.map((r) => ({ id: r.userId, name: r.displayName }))}
          onClose={(sent) => {
            setWriting(false);
            if (sent) setPicked(new Set());
          }}
        />
      )}
    </section>
  );
}

/** Сообщение отмеченным пользователям: уходит им в Telegram от бота-компаньона, простым текстом. */
function MessageDialog({ recipients, onClose }: { recipients: { id: string; name: string }[]; onClose: (sent: boolean) => void }) {
  const [text, setText] = useState('');
  const send = trpc.admin.message.useMutation({
    onSuccess: (r) => {
      const lost = r.failed + r.missing;
      if (lost) toast(t('Поставлено в очередь бота: {sent}, не удалось: {lost}', { sent: r.sent, lost }), 'error');
      else toast(t('Сообщение поставлено в очередь бота: {n}', { n: r.sent }));
      onClose(true);
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const body = text.trim();
  return (
    <Dialog open onOpenChange={(v) => !v && !send.isPending && onClose(false)} title={t('Сообщение через бота')}>
      <div className="space-y-4">
        <div className="text-sm text-dim">
          <span className="text-text">{recipients.length} {tn(recipients.length, 'получатель|получателя|получателей')}:</span>{' '}
          {recipients.slice(0, 8).map((r) => r.name).join(', ')}
          {recipients.length > 8 && ` ${t('и ещё {n}', { n: recipients.length - 8 })}`}
        </div>
        <Textarea autoFocus rows={7} maxLength={ADMIN_MESSAGE_MAX} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Текст сообщения')} />
        <div className="flex items-center justify-between gap-4">
          <span className="text-[11px] text-mute">
            {t('Придёт в Telegram от бота простым текстом, без разметки.')} {text.length} / {ADMIN_MESSAGE_MAX}
          </span>
          <div className="flex shrink-0 gap-2">
            <Button size="sm" variant="ghost" disabled={send.isPending} onClick={() => onClose(false)}>{t('Отмена')}</Button>
            <Button size="sm" disabled={!body || send.isPending} onClick={() => send.mutate({ userIds: recipients.map((r) => r.id), text: body })}>
              {send.isPending ? <Spinner /> : <Send size={14} />} {t('Отправить')}
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
