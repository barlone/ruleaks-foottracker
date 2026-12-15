import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import clsx from 'clsx';
import { Bell, Check, MessagesSquare, Pause, Play, RefreshCw, Search, Send, SmilePlus, UserRound } from 'lucide-react';
import { tgTimeToIso, type TgTrackingChange } from '@ft/shared';
import { Button, ConfirmDeleteBtn, CopyButton, Empty, Spinner, Tag } from '../../components/ui.tsx';
import { errorText } from '../../lib/errors.ts';
import { fmtUtc } from '../../lib/format.ts';
import { t } from '../../lib/i18n.ts';
import { tableCls } from '../../lib/listView.ts';
import { trpc, type RouterOutputs } from '../../lib/trpc.ts';
import { DossiersButton } from './DossiersButton.tsx';
import { useTrackingOps } from './trackings.ts';

// «Отслеживания»: за чьими данными следит API-шлюз и что в них нового. Вкладка — вид отслеживаний; пока он один.

const TABS = [{ id: 'tg', label: 'Комментарии в Telegram', icon: Send, Content: TgTrackings }] as const;

export function TrackingsPage() {
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('tg');
  const { Content } = TABS.find((x) => x.id === tab)!;
  return (
    <div className="space-y-6 pt-2.5 pb-6 pl-6 pr-[30px]">
      <header className="animate-fade-up">
        <h1 className="text-2xl font-extrabold">{t('Отслеживания')}</h1>
        <p className="mt-1 text-sm text-dim">{t('Изменения в данных, которые вас интересуют: что появилось с последнего просмотра.')}</p>
      </header>
      <nav className="-mt-2 flex gap-1 border-b border-line">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={clsx(
              '-mb-px flex cursor-pointer items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-semibold transition',
              tab === id ? 'border-mint text-mint' : 'border-transparent text-dim hover:text-text',
            )}
          >
            <Icon size={15} /> {t(label)}
          </button>
        ))}
      </nav>
      <Content />
    </div>
  );
}

/** Как часто открытая страница спрашивает, что нового. */
const CHECK_MS = 60_000;

/** Время последнего изменения строки — для порядка «сначала новое». */
const changedAt = (c: TgTrackingChange | undefined) =>
  c ? [c.comments, c.likes, c.attrs].map((x) => tgTimeToIso(x) ?? '').sort().at(-1)! : '';

function TgTrackings() {
  const me = trpc.auth.me.useQuery();
  const active = !!me.data?.access.active;
  // «Всегда»: просмотр комментариев в соседнем разделе меняет и точки, и список нового.
  const list = trpc.trackings.list.useQuery(undefined, { refetchOnMount: 'always' });
  const check = trpc.trackings.check.useQuery(undefined, { refetchOnMount: 'always', refetchInterval: CHECK_MS });

  if (list.error && !list.data) return <Empty><span className="text-danger">{errorText(list.error)}</span></Empty>;
  if (!list.data) return <Empty><Spinner /></Empty>;
  if (!list.data.length) {
    return (
      <Empty>
        {t('Пока никто не отслеживается. Найдите пользователя в разделе «Поиск в Telegram» и нажмите «Отслеживать» над результатом.')}
      </Empty>
    );
  }

  const changes = new Map((check.data ?? []).map((c) => [c.tgid, c]));
  const rows = [...list.data].sort((a, b) =>
    changedAt(changes.get(b.tgid)).localeCompare(changedAt(changes.get(a.tgid)))
    || (tgTimeToIso(b.createdAt) ?? '').localeCompare(tgTimeToIso(a.createdAt) ?? ''));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="font-mono text-xs text-dim">
          {t('Отслеживается: {n}', { n: rows.length })}
          {check.data && <> · <span className="text-mint">{t('с изменениями: {n}', { n: rows.filter((r) => changes.has(r.tgid)).length })}</span></>}
          {check.error && <span className="text-danger"> · {errorText(check.error)}</span>}
        </div>
        <Button
          size="sm"
          disabled={check.isFetching || list.isFetching}
          onClick={() => {
            void list.refetch();
            void check.refetch();
          }}
        >
          {check.isFetching || list.isFetching ? <Spinner className="size-3.5" /> : <RefreshCw size={14} />} {t('Проверить')}
        </Button>
      </div>
      <div className={tableCls.wrap}>
        <table className={tableCls.table}>
          <thead>
            <tr>
              <th className={tableCls.th}>{t('Пользователь')}</th>
              <th className={tableCls.th}>{t('Новое')}</th>
              <th className={tableCls.th}>{t('Комментарии просмотрены')}</th>
              <th className={tableCls.th}>{t('Реакции просмотрены')}</th>
              <th className={tableCls.th}>{t('Отслеживается с')}</th>
              <th className={tableCls.th} />
            </tr>
          </thead>
          <tbody>
            {rows.map((x) => <Row key={x.tgid} x={x} change={changes.get(x.tgid)} active={active} />)}
          </tbody>
        </table>
      </div>
      <p className="font-mono text-[11px] text-mute">
        {t('Новое считается просмотренным, когда открыты комментарии или реакции пользователя. Время — по часам API-сервера.')}
      </p>
    </div>
  );
}

const iconCls = 'grid size-7 cursor-pointer place-items-center rounded-md text-mute transition hover:bg-mint/10 hover:text-mint disabled:pointer-events-none disabled:opacity-40';

function Row({ x, change, active }: { x: RouterOutputs['trackings']['list'][number]; change: TgTrackingChange | undefined; active: boolean }) {
  const { remove, freeze, seenAttrs } = useTrackingOps();
  const time = `${tableCls.td} whitespace-nowrap font-mono text-xs text-mute`;
  const open = (mode: 'comments' | 'likes') => ({ to: '/search/telegram', search: { mode, q: x.tgid } }) as const;
  return (
    <tr className={clsx('border-b border-line-soft transition last:border-0 hover:bg-mint/5', change && 'bg-mint/[0.04]')}>
      <td className={tableCls.td}>
        <div className="flex items-center gap-2.5">
          <UserRound size={16} className={clsx('shrink-0', x.frozen ? 'text-mute' : 'text-mint')} />
          <Link {...open('comments')} preload={false} className={clsx('font-mono font-semibold hover:text-mint', x.frozen && 'text-dim')}>{x.tgid}</Link>
          {x.frozen && <Tag tone="dim">{t('приостановлено')}</Tag>}
          {x.notifyAlias && (
            <span title={t('Об изменениях API-сервер сообщает через бота: {alias}', { alias: x.notifyAlias })}><Bell size={13} className="text-mute" /></span>
          )}
        </div>
      </td>
      <td className={tableCls.td}>
        <div className="flex flex-wrap items-center gap-1.5">
          {change?.comments && (
            <Link {...open('comments')} preload={false} title={t('Последнее изменение: {at}', { at: fmtUtc(change.comments) })}><Tag>{t('комментарии')}</Tag></Link>
          )}
          {change?.likes && (
            <Link {...open('likes')} preload={false} title={t('Последнее изменение: {at}', { at: fmtUtc(change.likes) })}><Tag>{t('реакции')}</Tag></Link>
          )}
          {change?.attrs && (
            <button
              type="button"
              disabled={seenAttrs.isPending}
              onClick={() => seenAttrs.mutate({ tgid: x.tgid })}
              title={`${t('Последнее изменение: {at}', { at: fmtUtc(change.attrs) })}. ${t('Нажмите, чтобы отметить просмотренным')}`}
              className="cursor-pointer"
            >
              <Tag tone="warn">{t('имя, ник или телефон')} <Check size={11} /></Tag>
            </button>
          )}
          {!change && <span className="text-mute">—</span>}
        </div>
      </td>
      <td className={time}>{fmtUtc(x.commentsAt)}</td>
      <td className={time}>{fmtUtc(x.likesAt)}</td>
      <td className={time}>{fmtUtc(x.createdAt)}</td>
      <td className={tableCls.td}>
        <div className="flex items-center justify-end gap-1">
          <DossiersButton dossiers={x.dossiers} className={iconCls} />
          <CopyButton value={x.tgid} title={t('Скопировать: {label}', { label: 'Telegram ID' })} className="grid size-7 place-items-center rounded-md hover:bg-mint/10" />
          <Link {...open('comments')} preload={false} title={t('Все комментарии пользователя')} className={iconCls}><MessagesSquare size={15} /></Link>
          <Link {...open('likes')} preload={false} title={t('Реакции')} className={iconCls}><SmilePlus size={15} /></Link>
          <Link to="/search" search={{ kind: 'tgid', q: x.tgid }} preload={false} title={t('Поиск по атрибутам')} className={iconCls}><Search size={15} /></Link>
          {active && (
            <button
              type="button"
              disabled={freeze.isPending}
              onClick={() => freeze.mutate({ tgid: x.tgid, frozen: !x.frozen })}
              title={x.frozen ? t('Возобновить с текущего момента') : t('Приостановить: изменения за время паузы не сообщаются')}
              className={iconCls}
            >
              {freeze.isPending ? <Spinner className="size-3.5" /> : x.frozen ? <Play size={15} /> : <Pause size={15} />}
            </button>
          )}
          {remove.isPending ? <span className="grid size-7 place-items-center"><Spinner className="size-3.5" /></span> : (
            <ConfirmDeleteBtn onConfirm={() => remove.mutate({ tgid: x.tgid })} title={t('Убрать из отслеживаний')} className="!ml-0 !size-7 !opacity-100" />
          )}
        </div>
      </td>
    </tr>
  );
}
