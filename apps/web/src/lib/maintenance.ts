import { useEffect } from 'react';
import { create } from './store.ts';

// Остановка сервиса на обновление (сервер — apps/server/src/maintenance.ts). Вкладка держит поток событий: по нему
// приходит «остановка через N мс» и «bye» при закрытии. Дальше вкладка сама опрашивает состояние, пока сервер не ответит.

export type Phase =
  | { kind: 'ok' }
  /** Объявлена остановка; deadline — по часам страницы (performance.now). */
  | { kind: 'warning'; deadline: number }
  | { kind: 'down' };

type State = { commit: string | null; stopInMs: number | null };
/** up — сервер работает; down — прокси отвечает за него ошибкой; offline — нет связи у самого пользователя. */
export type Probe = { kind: 'up'; state: State | null } | { kind: 'down' } | { kind: 'offline' };

export const maintenance = create<Phase>({ kind: 'ok' });

/** Ответ на вопрос «сервер жив?». 4xx — жив (в том числе прежняя версия без этого адреса). */
export function readProbe(status: number, body: unknown): Probe {
  if (status >= 500) return { kind: 'down' };
  const b = body as Partial<State> | null;
  const known = !!b && typeof b === 'object' && 'stopInMs' in b;
  return { kind: 'up', state: known ? { commit: b.commit ?? null, stopInMs: b.stopInMs ?? null } : null };
}

async function probe(): Promise<Probe> {
  try {
    const res = await fetch('/trpc/app.status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    return readProbe(res.status, await res.json().catch(() => null));
  } catch {
    return { kind: 'offline' };
  }
}

/** Сервер шлёт ping раз в 20 с; тишина дольше — соединение мертво, хотя браузер этого ещё не знает. */
const SILENCE_MS = 45_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Редактор графа держит несохранённую правку и отвечает на beforeunload — спрашиваем его же, не закрывая страницу. */
const unsaved = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

/**
 * Следит за сервером, пока открыта страница. userId — вошедший (поток событий только для него); failed — страница
 * не смогла узнать, кто вошёл: возможно, её открыли во время обновления. onBack — сервер снова отвечает, версия прежняя.
 */
export function useMaintenanceWatch(userId: string | null, failed: boolean, onBack: () => void) {
  useEffect(() => {
    let stopped = false;
    let events: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let commit: string | null = null;
    /** Ответов «сервер лежит» подряд и попыток открыть поток подряд. */
    let downs = 0;
    let tries = 0;

    const later = (fn: () => void, ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(fn, ms);
    };
    // Случайная добавка — чтобы после запуска все вкладки не пришли одновременно.
    const soon = () => later(() => void check(), 2000 + Math.random() * 1000);

    const drop = () => {
      clearTimeout(watchdog);
      events?.close();
      events = null;
    };
    const alive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => { drop(); void check(); }, SILENCE_MS);
    };

    const goDown = () => {
      drop();
      maintenance.set({ kind: 'down' });
      soon();
    };

    const onState = (s: State) => {
      downs = 0;
      if (commit === null) commit = s.commit;
      if (s.stopInMs === null) {
        // Остановку отменили.
        clearTimeout(timer);
        if (maintenance.get().kind === 'warning') maintenance.set({ kind: 'ok' });
        return;
      }
      maintenance.set({ kind: 'warning', deadline: performance.now() + s.stopInMs });
      later(goDown, s.stopInMs);
    };

    const listen = () => {
      clearTimeout(timer);
      if (!userId || stopped) return;
      drop();
      const es = new EventSource('/trpc/app.events');
      events = es;
      alive();
      es.addEventListener('ping', alive);
      es.addEventListener('state', (e) => { tries = 0; alive(); onState(JSON.parse((e as MessageEvent<string>).data) as State); });
      es.addEventListener('bye', goDown);
      es.onerror = () => {
        if (events !== es) return;
        drop();
        // Поток оборвался: сеть, прокси или сервер. Отсчёт, если он идёт, не сбивается.
        if (maintenance.get().kind !== 'warning') later(() => void check(), 1000);
      };
    };

    const back = async (s: State | null) => {
      const changed = !userId || (s?.commit != null && commit !== null && s.commit !== commit);
      if (changed) {
        // Новая версия: файлов прежней сборки на сервере уже нет. Граф с несохранённой правкой успевает её дослать.
        for (let i = 0; i < 20 && unsaved(); i++) await sleep(500);
        if (!stopped) window.location.reload();
        return;
      }
      maintenance.set({ kind: 'ok' });
      onBack();
      listen();
    };

    const check = async () => {
      const r = await probe();
      if (stopped) return;
      const down = maintenance.get().kind === 'down';
      if (r.kind === 'down') {
        downs++;
        // Один ответ 5xx — ещё не остановка.
        if (!down && downs >= 2) return goDown();
        return soon();
      }
      if (r.kind === 'offline') return events ? undefined : soon();
      downs = 0;
      // Срок вышел, но сервер ещё дорабатывает последние секунды.
      if (down) return r.state?.stopInMs != null ? soon() : void back(r.state);
      // Сервер отвечает, а поток не открылся (сессия кончилась, слишком много вкладок): всё реже.
      if (userId && !events) later(listen, Math.min(60_000, 2000 * 2 ** tries++));
    };

    // Вкладка вернулась на передний план или компьютер проснулся: таймеры фоновой вкладки могли отстать.
    const wake = () => { if (!document.hidden && maintenance.get().kind !== 'warning') void check(); };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);

    // При смене пользователя экран обновления не сбрасывается: проверка идёт дальше.
    if (maintenance.get().kind === 'down') soon();
    else if (userId) listen();
    else if (failed) void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
      drop();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, failed && !userId]);
}
