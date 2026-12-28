import type { ListFillJobView } from '@ft/shared';
import { t, tx } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';
import { useListJobRefresh } from './useListJobRefresh.ts';

// Заливка по особому условию (apps/server/src/search/listFill.ts): длительное задание сервера.

export const listFillActive = (job: Pick<ListFillJobView, 'state'> | null | undefined): boolean => job?.state === 'queued' || job?.state === 'running';

export function useListFillState(enabled: boolean) {
  return trpc.listFill.current.useQuery(undefined, {
    enabled,
    refetchInterval: (q) => (listFillActive(q.state.data?.job) ? 2000 : false),
    refetchIntervalInBackground: true,
  });
}

/** На странице списка: залитое показывается по ходу, итог (и почему остановилось) — сообщением. */
export function useListFillRefresh(listId: string, rows: number, enabled: boolean) {
  const { data } = useListFillState(enabled);
  useListJobRefresh(data?.job ?? null, listId, rows, (j) => j.filled, (j) =>
    (j.state === 'done' ? { text: t('Заливка по условию завершена') } : j.state === 'failed' ? { text: tx(j.error ?? ''), error: true } : null));
}
