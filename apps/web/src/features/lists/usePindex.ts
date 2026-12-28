import { useEffect, useState } from 'react';
import { applyListCells, pindexActive } from '@ft/shared';
import { errorText } from '../../lib/errors.ts';
import { t, tx } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';
import { useRowQueue } from './rowQueue.ts';

/**
 * Расчёт, начало которого видела эта вкладка: об итоге сообщается один раз. Вне компонента — уход с «Данных» и
 * возвращение не теряют итог (список в кэше ещё без него).
 */
let watched: string | null = null;

/**
 * Расчёт PIndex по Telegram ID ячейки (меню ячейки, apps/server/src/search/pindex.ts). Итог в ячейку пишет сервер,
 * здесь он только повторяется в кэше списка. enabled — в списке есть что и куда считать, и его можно править.
 */
export function usePindex(listId: string, enabled: boolean) {
  const utils = trpc.useUtils();
  const queue = useRowQueue(listId);
  const [starting, setStarting] = useState(false);
  const current = trpc.pindex.current.useQuery(undefined, {
    enabled,
    refetchInterval: (q) => (pindexActive(q.state.data?.job) ? 1500 : false),
    refetchIntervalInBackground: true,
  });
  const cancel = trpc.pindex.cancel.useMutation({
    onError: (e) => toast(errorText(e), 'error'),
    onSettled: () => void utils.pindex.current.invalidate(),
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
    if (job.state !== 'done' || job.value === null) return;
    const { rowId, columnId, value } = job;
    if (job.listId === listId) {
      queue.patch((l) => ({ ...l, rows: l.rows.map((r) => (r.id === rowId ? applyListCells(r, [{ columnId, value }], l.columns) : r)) }));
    } else void utils.lists.get.invalidate({ id: job.listId });
    toast(t('PIndex {value}: оценено комментариев {rated} из {total}', { value, rated: job.rated, total: job.total })
      + (job.truncated ? ` ${t('(шлюз отдал не все комментарии)')}` : ''));
  }, [job, listId, queue, utils]);

  return {
    /** null — воркеры на сайте выключены (или ещё неизвестно): считать нечем, и пункта меню нет. */
    state: enabled && current.data ? { available: current.data.available, busy: starting || pindexActive(job) } : null,
    /** Идущий расчёт по этому списку. */
    job: job && job.listId === listId && pindexActive(job) ? job : null,
    starting,
    /** Отмена принята: воркер заканчивает начатую порцию комментариев. */
    cancelling: !!job && cancel.variables?.id === job.id && (cancel.isPending || cancel.data === true),
    /** Есть ли воркер на связи, меняется без ведома страницы: спрашивается заново при открытии меню. */
    refresh: () => void utils.pindex.current.invalidate(),
    cancel: (id: string) => cancel.mutate({ id }),
    async start(cell: { rowId: string; tgColumnId: string; columnId: string }) {
      setStarting(true);
      try {
        // Строка или её ID могли быть только что введены: сервер читает их из списка, поэтому правки уходят раньше.
        await queue.run(async () => {});
        const started = await utils.client.pindex.start.mutate({ listId, ...cell });
        utils.pindex.current.setData(undefined, { available: true, job: started });
      } catch (e) {
        toast(errorText(e), 'error');
        void utils.pindex.current.invalidate();
      } finally {
        setStarting(false);
      }
    },
  };
}
