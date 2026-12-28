import { LIST_PINDEX, listOpenColumns, pindexActive } from '@ft/shared';
import { t } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';
import { useListJobRefresh } from './useListJobRefresh.ts';
import type { ListData } from './lists.ts';

// Операция «Расчёт PIndex» (apps/server/src/search/pindexList.ts): можно ли её запустить и как идёт расчёт.

/** idleMs — как часто узнавать о воркере, когда расчёта нет; 0 — не узнавать. */
export function usePindexListState(enabled: boolean, idleMs = 0) {
  return trpc.pindex.currentList.useQuery(undefined, {
    enabled,
    refetchInterval: (q) => (pindexActive(q.state.data?.job) ? 2000 : idleMs || false),
    refetchIntervalInBackground: true,
  });
}

export const pindexTargets = (list: ListData) => listOpenColumns(list.columns).filter((c) => c.type === LIST_PINDEX);
export const pindexSources = (list: ListData) => list.columns.filter((c) => c.type === 'tgids');

/** Почему операция недоступна; null — доступна. state: undefined — о воркерах ещё неизвестно, null — на сайте они выключены. */
export function pindexUnavailable(list: ListData, state: { available: boolean } | null | undefined): string | null {
  if (!pindexSources(list).length) return t('нужна колонка «Telegram ID»');
  if (!list.columns.some((c) => c.type === LIST_PINDEX)) return t('нужна колонка «PIndex»');
  if (!pindexTargets(list).length) return t('колонка PIndex неизменяемая');
  return state === undefined || state?.available ? null : t('нет воркера, умеющего считать PIndex');
}

/** На странице списка: пока расчёт пишет в этот список, показанные строки обновляются, в конце — сообщение. */
export function usePindexListRefresh(listId: string, rows: number, enabled: boolean) {
  const { data } = usePindexListState(enabled);
  useListJobRefresh(data?.job ?? null, listId, rows, (j) => j.written, (j) =>
    (j.state === 'done' ? { text: t('Расчёт PIndex завершён') } : j.state === 'failed' ? { text: t('Расчёт PIndex прерван'), error: true } : null));
}
