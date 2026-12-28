import { useEffect, useRef } from 'react';
import { LIST_PINDEX, listOpenColumns, pindexActive, type PindexListJobView } from '@ft/shared';
import { t } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';
import { useRowQueue } from './rowQueue.ts';
import type { ListData } from './lists.ts';

// Операция «Расчёт PIndex» (apps/server/src/search/pindexList.ts): можно ли её запустить и как идёт расчёт.

/** Как часто открытый список перечитывается, пока в него пишет расчёт. */
const REFRESH_MS = 15_000;
/** Больше строк — перечитывается только в конце: список целиком — это мегабайты. */
const REFRESH_MAX_ROWS = 10_000;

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

/** Расчёт, начало которого видела эта вкладка: об итоге сообщается один раз. */
let watched: string | null = null;

/** На странице списка: пока расчёт пишет в этот список, показанные строки обновляются, в конце — сообщение. */
export function usePindexListRefresh(listId: string, rows: number, enabled: boolean) {
  const queue = useRowQueue(listId);
  const { data } = usePindexListState(enabled);
  const job: PindexListJobView | null = data?.job ?? null;
  const shown = useRef({ id: '', written: 0, at: 0 });
  useEffect(() => {
    if (!job) return;
    const last = shown.current;
    if (last.id !== job.id) shown.current = { id: job.id, written: 0, at: 0 };
    const active = pindexActive(job);
    const changed = job.listId === listId && job.written !== shown.current.written;
    if (active) {
      watched = job.id;
      if (!changed || rows > REFRESH_MAX_ROWS || Date.now() - shown.current.at < REFRESH_MS) return;
    } else {
      if (watched !== job.id) return;
      watched = null;
      if (job.state === 'done') toast(t('Расчёт PIndex завершён'));
      else if (job.state === 'failed') toast(t('Расчёт PIndex прерван'), 'error');
      if (job.listId !== listId) return;
    }
    shown.current = { id: job.id, written: job.written, at: Date.now() };
    queue.reload();
  }, [job, listId, rows, queue]);
}
