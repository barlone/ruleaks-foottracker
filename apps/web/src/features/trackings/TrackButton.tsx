import { Radar } from 'lucide-react';
import { Button, Spinner } from '../../components/ui.tsx';
import { errorText } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';
import { useTrackingOps } from './trackings.ts';

/** Добавить пользователя Telegram в отслеживания или убрать, если он там уже есть (приостановленный — тоже есть). */
export function TrackButton({ tgid }: { tgid: string }) {
  const me = trpc.auth.me.useQuery();
  const active = !!me.data?.access.active;
  const list = trpc.trackings.list.useQuery(undefined, { enabled: active });
  const { add, remove } = useTrackingOps();
  if (!active) return null;

  const tracked = !!list.data?.some((x) => x.tgid === tgid);
  const busy = list.isLoading || add.isPending || remove.isPending;
  // Список не получен — неизвестно, что предлагать; щелчок запрашивает его снова.
  const failed = !list.data && !!list.error;
  return (
    <Button
      size="sm"
      variant={tracked ? 'danger' : 'outline'}
      disabled={busy || (failed && list.isFetching)}
      onClick={() => (failed ? void list.refetch() : (tracked ? remove : add).mutate({ tgid }))}
      title={failed ? `${errorText(list.error)}. ${t('Нажмите, чтобы повторить')}` : tracked ? t('Убрать пользователя из отслеживаний') : t('Сообщать о новых комментариях и реакциях пользователя — раздел «Отслеживания»')}
    >
      {busy ? <Spinner className="size-3.5" /> : <Radar size={15} />}
      {tracked ? t('Не отслеживать') : t('Отслеживать')}
    </Button>
  );
}
