import { useEffect } from 'react';
import { pindexActive } from '@ft/shared';
import { errorText } from '../../lib/errors.ts';
import { t, tx } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';

/** Расчёт, начало которого видела эта вкладка: об итоге сообщается один раз, даже если со страницы уходили. */
let watched: string | null = null;

/**
 * Расчёт PIndex по комментариям результата поиска (apps/server/src/search/pindexSearch.ts). enabled — результат есть,
 * и это комментарии одного пользователя.
 */
export function usePindexSearch(searchId: string, enabled: boolean) {
  const utils = trpc.useUtils();
  const current = trpc.pindex.currentSearch.useQuery(undefined, {
    enabled,
    refetchInterval: (q) => (pindexActive(q.state.data?.job) ? 1500 : false),
    refetchIntervalInBackground: true,
  });
  const marks = trpc.pindex.searchMarks.useQuery({ searchId }, { enabled });
  const refresh = () => void utils.pindex.currentSearch.invalidate();
  const start = trpc.pindex.startSearch.useMutation({
    onSuccess: (job) => utils.pindex.currentSearch.setData(undefined, { available: true, job }),
    onError: (e) => {
      toast(errorText(e), 'error');
      refresh();
    },
  });
  const cancel = trpc.pindex.cancelSearch.useMutation({
    onError: (e) => toast(errorText(e), 'error'),
    onSettled: refresh,
  });
  const job = current.data?.job ?? null;

  useEffect(() => {
    if (!job) return;
    if (pindexActive(job)) {
      watched = job.id;
      return;
    }
    if (watched !== job.id) return;
    watched = null;
    if (job.state === 'failed') toast(tx(job.error ?? ''), 'error');
    if (job.state !== 'done') return;
    void utils.pindex.searchMarks.invalidate({ searchId: job.searchId });
    // На странице другого поиска панели этого расчёта не видно.
    if (job.searchId !== searchId) toast(t('PIndex рассчитан — откройте тот поиск из истории'));
  }, [job, searchId, utils]);

  return {
    /** null — воркеры на сайте выключены (или ещё неизвестно): считать нечем, и пункта меню нет. */
    state: enabled && current.data ? { available: current.data.available, busy: start.isPending || pindexActive(job) } : null,
    /** Готовый расчёт этого поиска. */
    data: (enabled && marks.data) || null,
    /** Идущий расчёт этого поиска. */
    job: enabled && job?.searchId === searchId && pindexActive(job) ? job : null,
    /** Отмена принята: воркер заканчивает начатую порцию комментариев. */
    cancelling: !!job && cancel.variables?.id === job.id && (cancel.isPending || cancel.data === true),
    refresh,
    start: () => start.mutate({ searchId }),
    cancel: (id: string) => cancel.mutate({ id }),
  };
}
