import clsx from 'clsx';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { KeyRound } from 'lucide-react';
import { Empty, Spinner } from '../../components/ui.tsx';
import { tableCls } from '../../lib/listView.ts';
import { trpc } from '../../lib/trpc.ts';
import { ago, fmtDate } from '../../lib/format.ts';
import { errorText } from '../../lib/errors.ts';
import { t, tn } from '../../lib/i18n.ts';
import { VkTokens } from './VkTokens.tsx';

// Раздел администратора (users.admin). Открывается надписью версии внизу боковой панели. Два раздела рядом в
// заголовке: «Система» (возможности; первая — таблица последней активности пользователей, user_activity) и
// «Настройки» с вкладками (первая — нативные токены API VK). Раздел и вкладка — в адресе (?section=&tab=).

const SECTIONS = [
  { id: 'system', label: 'Система', hint: 'Системные возможности — раздел администратора.' },
  { id: 'settings', label: 'Настройки', hint: 'Системные настройки — раздел администратора.' },
] as const;

const SETTINGS_TABS = [{ id: 'vk-tokens', label: 'Нативные токены API VK', icon: KeyRound }] as const;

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
      {config.data && section === 'system' && <Activity enabled={config.data.activity} />}
      {config.data && section === 'settings' && (
        <>
          <nav className="flex gap-1 border-b border-line">
            {SETTINGS_TABS.map(({ id, label, icon: Icon }) => (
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
        </>
      )}
    </div>
  );
}

function Activity({ enabled }: { enabled: boolean }) {
  // Таблица обновляется сама, пока раздел открыт и вкладка на виду.
  const list = trpc.admin.activity.useQuery(undefined, { enabled, refetchInterval: 10_000 });
  const rows = list.data ?? [];
  const online = rows.filter((r) => Date.now() - new Date(r.seenAt).getTime() < ONLINE_MS).length;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 className="text-lg font-bold">{t('Активность пользователей')}</h2>
        {enabled && list.data && (
          <span className="font-mono text-xs text-mute">
            {t('сейчас на сайте: {n}', { n: online })} · {rows.length} {tn(rows.length, 'пользователь|пользователя|пользователей')}
          </span>
        )}
        {list.isFetching && <Spinner />}
      </div>
      <p className="max-w-3xl text-sm text-dim">
        {t('Последняя операция каждого пользователя: кто работает прямо сейчас. «Был на сайте» — последний запрос открытой вкладки, включая фоновые; «Действие» — последняя операция самого пользователя.')}
      </p>

      {!enabled && <Empty>{t('Активность не ведётся: для неё нужна база данных сайта ([project-db]).')}</Empty>}
      {list.error && <Empty>{errorText(list.error)}</Empty>}
      {enabled && list.data?.length === 0 && <Empty>{t('Пока никого не было')}</Empty>}

      {!!rows.length && (
        <div className={tableCls.wrap}>
          <table className={tableCls.table}>
            <thead>
              <tr>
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
                    <td className={tableCls.td}>
                      <div className="flex items-center gap-2.5">
                        <span
                          title={here ? t('Сейчас на сайте') : undefined}
                          className={clsx('size-2 shrink-0 rounded-full', here ? 'bg-mint shadow-glow-sm' : 'bg-mute/40')}
                        />
                        <span className="font-semibold">{r.displayName}</span>
                        {r.username && <span className="font-mono text-xs text-mute">@{r.username}</span>}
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
    </section>
  );
}
