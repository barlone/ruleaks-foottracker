import { useMemo, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';
import { trpc } from '../../lib/trpc.ts';
import type { ListData } from './lists.ts';

// Очередь правок строк списка. Правка видна сразу (в кэше lists.get), а на сервер уходит по очереди, поэтому какое-то
// время кэш новее сервера. Список, загруженный в это время целиком, откатил бы ещё не отправленное. Отсюда правила:
//   • очередь — одна на список и живёт вне компонентов: уход с вкладки «Данные» её не обрывает;
//   • пока она не пуста, список не перезагружается (useListQuery), а начатая загрузка отменяется;
//   • отменённая или пропущенная загрузка выполняется, когда очередь опустеет;
//   • то, что меняет список целиком (структура, импорт), ждёт своей очереди (RowQueue.run).

interface Queue {
  tail: Promise<unknown>;
  pending: number;
  /** Список на сервере менялся не только этими правками (или правка не прошла): после очереди — перечитать. */
  reload: boolean;
}

const queues = new Map<string, Queue>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((f) => f());
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};

export const useRowsPending = (id: string): number => useSyncExternalStore(subscribe, () => queues.get(id)?.pending ?? 0);

export interface RowQueue {
  /** Поменять список в кэше. Идущая загрузка отменяется (её ответ снят до этой правки) и повторяется после. */
  patch(fn: (l: ListData) => ListData): void;
  /** Выполнить действие после всех правок, стоящих в очереди. Ошибка действия — у вызвавшего, очередь идёт дальше. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Стоят ли в очереди ещё действия, кроме выполняемого сейчас. */
  hasNext(): boolean;
  /** Перечитать список с сервера — сразу или, если очередь не пуста, после неё. */
  reload(): void;
}

export function useRowQueue(id: string): RowQueue {
  const utils = trpc.useUtils();
  const client = useQueryClient();
  return useMemo(() => {
    const key = getQueryKey(trpc.lists.get, { id }, 'query');
    const reload = () => {
      const q = queues.get(id);
      if (q) q.reload = true;
      else void utils.lists.get.invalidate({ id });
    };
    return {
      reload,
      patch(fn) {
        const state = client.getQueryState(key);
        if (state?.data === undefined) return;
        const missed = state.isInvalidated || state.fetchStatus === 'fetching';
        // Сначала отмена: она возвращает данные к виду на начало загрузки.
        void utils.lists.get.cancel({ id });
        utils.lists.get.setData({ id }, (l) => (l ? fn(l) : l));
        if (missed) reload();
      },
      run(fn) {
        const q = queues.get(id) ?? { tail: Promise.resolve(), pending: 0, reload: false };
        queues.set(id, q);
        q.pending++;
        emit();
        const result = q.tail.then(fn);
        q.tail = result.then(() => {}, () => {}).then(() => {
          q.pending--;
          if (!q.pending) {
            queues.delete(id);
            if (q.reload || client.getQueryState(key)?.isInvalidated) reload();
          }
          emit();
        });
        return result;
      },
      hasNext: () => (queues.get(id)?.pending ?? 0) > 1,
    };
  }, [utils, client, id]);
}

/** Список целиком; пока правки строк не отправлены, с сервера не перечитывается. */
export function useListQuery(id: string) {
  const utils = trpc.useUtils();
  const pending = useRowsPending(id);
  return trpc.lists.get.useQuery({ id }, { enabled: !pending || !utils.lists.get.getData({ id }) });
}
