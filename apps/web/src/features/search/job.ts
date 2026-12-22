import { useEffect, useRef, type RefObject } from 'react';
import { FUZZY_MODES, GEO_MODES, SEARCH_KINDS, TG_MODES, type SearchSection } from '@ft/shared';
import { trpc } from '../../lib/trpc.ts';
import { isTransient } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';

// Общее для разделов поиска без разметки: подпись вида поиска, опрос задачи, запуск поиска из адреса.

/** Подпись вида поиска на текущем языке (вызывать при отрисовке). */
export function kindLabel(section: SearchSection, kind: string): string {
  const list: readonly { id: string; label: string }[] =
    section === 'attr' ? SEARCH_KINDS : section === 'tg' ? TG_MODES : section === 'geo' ? GEO_MODES : FUZZY_MODES;
  const label = list.find((k) => k.id === kind)?.label;
  return label ? t(label) : kind;
}

/** Открыт завершённый поиск с сохранёнными данными — страница показывает их в режиме редактирования. */
export const isEditingJob = (job: { state: string; saved?: boolean } | undefined): boolean => job?.state === 'done' && !!job.saved;

const RETRY_POLL_MS = 5000;

/**
 * Пауза до следующего опроса задачи: ms, пока она идёт. Сбой связи (сервер перезапускается) опрос не прекращает, а
 * только замедляет — иначе поиск остался бы «выполняется» навсегда: шлюз опрашивает сама страница. Отказ по существу
 * (задачи больше нет) — опрос окончен, хотя прежние данные ещё в кэше.
 */
export function pollEvery(error: unknown, running: boolean | undefined, ms: number): number | false {
  if (error) return isTransient(error) ? RETRY_POLL_MS : false;
  return running ? ms : false;
}

/** Опрос задачи, пока шлюз её считает. */
export function useSearchJob(jobId: string | null) {
  const utils = trpc.useUtils();
  const q = trpc.search.job.useQuery(
    { id: jobId ?? '' },
    // И в фоне: тяжёлый поиск идёт минутами, пользователь тем временем на другой вкладке.
    { enabled: !!jobId, refetchInterval: (q) => pollEvery(q.state.error, q.state.data?.state === 'running', 1500), refetchIntervalInBackground: true },
  );
  // Задача завершилась — обновить историю, чтобы там не осталось индикатора «выполняется».
  const state = q.data?.state;
  const section = q.data?.section;
  useEffect(() => {
    if (section && state && state !== 'running') void utils.search.recent.invalidate({ section });
  }, [state, section, utils]);
  return q;
}

/**
 * Открытый поиск — в адресе страницы (?job=<id>): «назад», F5, перезагрузка после обновления сервера и смена языка
 * показывают тот же результат, а не запускают поиск заново. Новый поиск пишет адрес без job — прежний результат
 * сразу уходит с экрана, — и дописывает id, когда сервер его дал.
 *
 * Поля формы при этом могут быть от другого запроса — заполняем их по открытому поиску. started — id поиска,
 * запущенного этой формой: его поля и так верны, а пользователь уже мог набирать следующий запрос.
 */
export function useFormOfJob<T extends { id: string }>(job: T | undefined, started: RefObject<string | null>, fill: (job: T) => void) {
  useEffect(() => {
    if (!job) return;
    if (started.current === job.id) started.current = null;
    else fill(job);
  }, [job?.id]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * Однократный запуск поиска из параметров ссылки (?q=…) при открытии страницы.
 * Ref защищает от двойного вызова эффекта в StrictMode — иначе в истории два одинаковых запроса.
 * requested берётся только с первого рендера: обычный поиск со страницы сам пишет параметры в адрес, и без этого
 * следом уходил бы второй, такой же запрос. ready — можно запускать (загружен доступ пользователя).
 */
export function useRunOnMount(fn: () => void, requested: boolean, ready: boolean) {
  const atMount = useRef(requested);
  const done = useRef(false);
  useEffect(() => {
    if (!atMount.current || !ready || done.current) return;
    done.current = true;
    fn();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);
}
