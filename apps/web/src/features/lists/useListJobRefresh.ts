import { useEffect, useRef } from 'react';
import { toast } from '../../lib/toast.ts';
import { useRowQueue } from './rowQueue.ts';

// Длительная операция над списком (расчёт PIndex, заливка по особому условию) пишет в список на сервере: пока она идёт,
// открытая страница перечитывает строки, в конце — сообщает итог.

/** Как часто открытый список перечитывается. */
const REFRESH_MS = 15_000;
/** Больше строк — перечитывается только в конце: список целиком — это мегабайты. */
const REFRESH_MAX_ROWS = 10_000;

/** Задания, ход которых видела эта вкладка: об итоге каждого сообщается один раз. */
const watched = new Set<string>();

/** written — счётчик записанного: изменился — в списке есть что перечитать. message — итог словами; null — молчать. */
export function useListJobRefresh<J extends { id: string; state: string; listId: string }>(
  job: J | null, listId: string, rows: number, written: (job: J) => number, message: (job: J) => { text: string; error?: boolean } | null,
) {
  const queue = useRowQueue(listId);
  const shown = useRef({ id: '', written: 0, at: 0 });
  useEffect(() => {
    if (!job) return;
    if (shown.current.id !== job.id) shown.current = { id: job.id, written: 0, at: 0 };
    const n = written(job);
    if (job.state === 'queued' || job.state === 'running') {
      watched.add(job.id);
      const changed = job.listId === listId && n !== shown.current.written;
      if (!changed || rows > REFRESH_MAX_ROWS || Date.now() - shown.current.at < REFRESH_MS) return;
    } else {
      if (!watched.delete(job.id)) return;
      const m = message(job);
      if (m) toast(m.text, m.error ? 'error' : undefined);
      if (job.listId !== listId) return;
    }
    shown.current = { id: job.id, written: n, at: Date.now() };
    queue.reload();
    // written и message — чистые функции от job.
  }, [job, listId, rows, queue]);
}
