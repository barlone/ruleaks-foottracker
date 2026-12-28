import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { CheckCircle2, type LucideIcon } from 'lucide-react';
import { Button, Card, Spinner } from '../../components/ui.tsx';
import { t, tx } from '../../lib/i18n.ts';

/** Карточка длительной операции над списком: ход, счётчики, отмена, итог. */
export function ListJobCard({ job, title, icon: Icon, here, percent, stats, busy, cancelling, onCancel, onDismiss, children }: {
  job: { state: string; listId: string; listTitle: string; error: string | null };
  title: string;
  icon: LucideIcon;
  /** Операция — над этим списком. */
  here: boolean;
  percent: number;
  stats: string;
  busy: boolean;
  cancelling: boolean;
  onCancel: () => void;
  onDismiss: () => void;
  children?: ReactNode;
}) {
  const active = job.state === 'queued' || job.state === 'running';
  return (
    <Card
      editing={job.state === 'failed'}
      title={<>{active ? <Spinner className="size-3" /> : job.state === 'done' ? <CheckCircle2 size={13} /> : <Icon size={13} />} {title}</>}
      actions={active ? (
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy || cancelling}>{cancelling ? t('отменяется…') : t('Отмена')}</Button>
      ) : (
        <Button size="sm" variant="ghost" onClick={onDismiss} disabled={busy}>{t('Скрыть')}</Button>
      )}
    >
      {!here && (
        <p className="mb-2 text-sm">
          {t('Операция идёт над другим списком:')}{' '}
          <Link to="/lists/$id" params={{ id: job.listId }} search={{ tab: 'operations' }} className="font-semibold hover:text-mint">{job.listTitle}</Link>
        </p>
      )}
      {active && (
        <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} className="mb-2 h-1.5 overflow-hidden rounded-full bg-line">
          <div className="h-full bg-mint transition-[width]" style={{ width: `${percent}%` }} />
        </div>
      )}
      <div className="font-mono text-xs text-dim">{stats}</div>
      {job.error && <div className="mt-2 text-xs text-danger">{tx(job.error)}</div>}
      {children}
    </Card>
  );
}
