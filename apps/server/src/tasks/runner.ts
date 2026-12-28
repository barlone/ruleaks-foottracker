import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';
import type { Lang } from '@ft/shared';
import { alert, errorLine } from '../alerting.ts';
import { TaskLost, type BotNotification, type Deps, type Task } from '../ports.ts';

// Исполнитель длительных заданий (очередь — TaskRepo, таблица tasks). Работает внутри сервера сайта:
//   • захват — при старте, по wakeTasks() после постановки задания и раз в POLL_MS: задания из очереди и идущие с
//     истёкшей арендой (исполнитель упал), не больше свободных слотов;
//   • аренда продлевается таймером, а не по ходу работы: один шаг задания (поиск на шлюзе) может ждать минуты;
//   • каждая запись хода и итога идёт с именем исполнителя — задание, перехваченное после истёкшей аренды,
//     прежний исполнитель изменить не может (beat отвечает lost, обработчик останавливается);
//   • отмена владельцем — флаг в базе, виден при продлении аренды; своё задание прерывается сразу (abortTask);
//   • штатная остановка сервера (stopTasks) возвращает задания в очередь — после запуска они идут дальше с
//     записанного хода. После падения то же самое происходит по истечении аренды.
// Обработчик вида (TaskHandler) обязан быть идемпотентным на шаг: после падения последний шаг повторяется.
// Внешние воркеры (tasks/remote.ts, маршруты /worker/v1) исполняют задания по тем же правилам: захват, аренда,
// запись под своим именем, флаг отмены — и тем же итогом (settleTask).

/** Сколько заданий идёт одновременно во всём процессе: каждое — непрерывный поток запросов к шлюзу. */
const SLOTS = 3;
/** Срок аренды: через столько после падения исполнителя задание подхватят. */
export const LEASE_MS = 60_000;
/** Как часто аренда продлевается (и проверяется флаг отмены). */
const BEAT_MS = 20_000;
/** Как часто исполнитель смотрит в очередь сам: задания с истёкшей арендой никто не «будит». */
const POLL_MS = 15_000;
/** Столько подхватов подряд без продвижения — задание роняет исполнитель: оно останавливается. */
export const MAX_ATTEMPTS = 5;
/**
 * Через сколько после сбоя по ходу работы (ошибка базы, исключение обработчика) задание подхватят заново: аренда
 * укорачивается до этого срока. Сбой — не итог: повтор идёт с записанного хода и считается в attempts.
 */
export const RETRY_MS = 5_000;
/** Чем заканчивается такое задание. */
export const TOO_MANY_ATTEMPTS = 'Задание остановлено: оно несколько раз подряд прерывалось сбоем сервера';
/** Задание короче этого завершается без сообщения в Telegram: владелец ещё на странице. */
const NOTIFY_MIN_MS = 2 * 60_000;

/** Почему обработчик остановлен: отмена владельцем, остановка сервера, задание перехвачено. */
type Stop = 'cancel' | 'shutdown' | 'lost';

export interface TaskControl {
  /** Поднят — работу надо прекратить и вернуть { state: 'stopped' } (итог запишет исполнитель). */
  readonly signal: AbortSignal;
  /** Записывает ход (точку продолжения) и продлевает аренду. После отмены или перехвата поднимает signal. */
  save(progress: unknown): Promise<void>;
}

/** Чем закончился обработчик: итог или остановка по signal. progress — ход на этот момент. */
export type TaskOutcome =
  | { state: 'done' | 'failed'; error?: string | null; progress: unknown }
  | { state: 'stopped'; progress: unknown }
  /** Сайт эту работу не умеет — обратно в очередь, ждать воркера; сам сайт заглянет в неё снова через delayMs. */
  | { state: 'requeue'; delayMs: number };

export interface TaskHandler {
  readonly kind: string;
  /**
   * Идёт с записанного хода (task.progress) до конца или до signal. Исключение — сбой, а не итог: задание подхватят
   * заново через RETRY_MS и повторят последний шаг (больше MAX_ATTEMPTS раз подряд — failed). Отказ, после которого
   * повторять незачем (нет прав, нет списка), обработчик возвращает сам как { state: 'failed' }.
   */
  run(task: Task, ctl: TaskControl): Promise<TaskOutcome>;
  /** Сообщение владельцу в Telegram об итоге (done / failed) на его языке; null — не сообщать. */
  notification?(task: Task, end: { state: 'done' | 'failed'; progress: unknown }, lang: Lang): BotNotification | null;
}

interface Running {
  ctrl: AbortController;
  stop: Stop | null;
  finished: Promise<void>;
}


type Log = (msg: string) => void;

/** Сообщение владельцу об итоге; его отсутствие (бота нет, задание короткое, сбой) итогу не мешает. */
async function notificationFor(
  deps: Deps, handler: Pick<TaskHandler, 'notification'>, task: Task, end: { state: 'done' | 'failed'; progress: unknown }, log: Log,
): Promise<BotNotification | undefined> {
  if (!deps.notifier || !handler.notification) return undefined;
  if (Date.now() - Date.parse(task.createdAt) < NOTIFY_MIN_MS) return undefined;
  try {
    const owner = await deps.users.get(task.ownerId);
    return handler.notification(task, end, owner?.settings.lang ?? 'ru') ?? undefined;
  } catch (e) {
    log(`задание ${task.kind} ${task.id}: уведомление не составлено — ${errorLine(e)}`);
    return undefined;
  }
}

/**
 * Итог задания от имени его исполнителя (сайт или воркер): завершено, остановлено ошибкой или отменено владельцем.
 * Сообщение владельцу пишется вместе с итогом. false — задание уже не этого исполнителя, ничего не записано.
 */
export async function settleTask(
  deps: Deps, handler: Pick<TaskHandler, 'notification'>, task: Task, runner: string,
  out: { state: 'done' | 'failed' | 'cancelled'; error?: string | null; progress: unknown }, log: Log,
): Promise<boolean> {
  const end = { state: out.state, error: out.error ?? null, progress: out.progress };
  const note = out.state === 'cancelled' ? undefined : await notificationFor(deps, handler, task, { state: out.state, progress: out.progress }, log);
  const written = await deps.tasks.finish(task.id, runner, end, note);
  const what = out.state === 'cancelled' ? 'отменено' : out.state;
  log(`задание ${task.kind} ${task.id}: ${written ? what : 'перехвачено другим исполнителем, итог не записан'}${end.error ? ` — ${end.error}` : ''}`);
  return written;
}

/** Событие «в очереди появилось задание»: его ждут длинные опросы воркеров. */
const queued = new EventEmitter();
queued.setMaxListeners(0);

/** Ждёт появления задания в очереди, но не дольше ms. */
export function waitQueued(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      queued.off('queued', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    queued.once('queued', done);
  });
}

export class Runner {
  /** Имя исполнителя: своё у каждого запуска процесса — задания прошлого запуска не считаются своими. */
  readonly id = `site:${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`;
  private handlers = new Map<string, TaskHandler>();
  private active = new Map<string, Running>();
  private claimDone?: Promise<void>;
  private again = false;
  private stopping = false;
  private poll: NodeJS.Timeout;

  constructor(private deps: Deps, handlers: readonly TaskHandler[], private log: (msg: string) => void) {
    for (const h of handlers) this.handlers.set(h.kind, h);
    this.poll = setInterval(() => void this.tick(), POLL_MS);
    this.poll.unref();
  }

  /** Захват заданий на свободные слоты. Вызовы не накладываются: пришедший во время захвата повторяет его после. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    if (this.claimDone) {
      this.again = true;
      return;
    }
    this.claimDone = this.claimAvailable();
    await this.claimDone;
    this.claimDone = undefined;
  }

  private async claimAvailable() {
    try {
      do {
        this.again = false;
        const free = SLOTS - this.active.size;
        if (free <= 0) break;
        const tasks = await this.deps.tasks.claim(this.id, [...this.handlers.keys()], free, LEASE_MS, { site: true });
        if (this.stopping) break; // stop вернёт только что захваченные задания в очередь.
        for (const t of tasks) this.launch(t);
      } while (this.again && !this.stopping);
    } catch (e) {
      this.log(`задания: захват не удался — ${errorLine(e)}`);
      alert('tasks:claim', `Очередь заданий: захват не удался: ${errorLine(e)}`);
    }
  }

  private launch(task: Task) {
    // Своё же задание с истёкшей арендой: база была недоступна дольше аренды, продления не прошли, а обработчик
    // жив. Захват аренду уже продлил — второй обработчик под тем же именем (запись хода его бы не отличила) не нужен.
    if (this.active.has(task.id)) {
      this.log(`задание ${task.kind} ${task.id}: аренда истекала, обработчик на месте — работа продолжается`);
      return;
    }
    const run: Running = { ctrl: new AbortController(), stop: null, finished: Promise.resolve() };
    this.active.set(task.id, run);
    this.log(`задание ${task.kind} ${task.id}: ${task.attempts ? `подхвачено после сбоя исполнителя (подряд: ${task.attempts})` : 'взято в работу'}`);
    run.finished = this.work(task, run)
      .catch((e) => {
        // Итог не записался (база недоступна): задание останется running, аренда истечёт — его подхватят снова.
        this.log(`задание ${task.kind} ${task.id}: итог не записан — ${errorLine(e)}`);
        alert('tasks:finish', `Очередь заданий: итог задания ${task.kind} не записан: ${errorLine(e)}`);
      })
      .finally(() => {
        this.active.delete(task.id);
        void this.tick();
      });
  }

  private halt(run: Running, why: Stop) {
    if (run.stop) return;
    run.stop = why;
    run.ctrl.abort();
  }

  private async work(task: Task, run: Running) {
    const handler = this.handlers.get(task.kind)!;
    /** Последний записанный ход: с ним задание завершается, если обработчик упал. */
    let saved = task.progress;
    const beat = async (progress?: unknown) => {
      const r = await this.deps.tasks.beat(task.id, this.id, LEASE_MS, progress);
      if (progress !== undefined && r !== 'lost') saved = progress;
      if (r !== 'ok') this.halt(run, r);
    };
    // Сбой продления не останавливает задание: если база вернётся до конца аренды — оно идёт дальше, иначе его
    // перехватят и следующая запись хода ответит lost.
    const timer = setInterval(() => void beat().catch((e) => this.log(`задание ${task.kind} ${task.id}: аренда не продлена — ${errorLine(e)}`)), BEAT_MS);

    let out: TaskOutcome | null = null;
    try {
      // Первое продление — до работы: задание могли отменить, пока оно ждало исполнителя после сбоя.
      await beat();
      if (run.stop) {
        out = { state: 'stopped', progress: saved };
      } else if (task.attempts > MAX_ATTEMPTS) {
        out = { state: 'failed', error: TOO_MANY_ATTEMPTS, progress: saved };
      } else {
        out = await handler.run(task, { signal: run.ctrl.signal, save: (p) => beat(p) });
      }
    } catch (e) {
      if (e instanceof TaskLost) {
        this.halt(run, 'lost');
        return;
      }
      this.log(`задание ${task.kind} ${task.id}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      alert(`task:${task.kind}`, `Задание ${task.kind} прервалось: ${errorLine(e)}`);
      // Исключение при остановке (отмена, выход сервера) — та же остановка.
      if (run.stop) out = { state: 'stopped', progress: saved };
    } finally {
      clearInterval(timer);
    }

    if (!out) {
      // Сбой по ходу работы — чаще всего один неудавшийся запрос к базе. Итогом он не становится: задание остаётся
      // running за этим исполнителем с короткой арендой, его подхватят заново (attempts + 1) и повторят последний шаг.
      // Не продлилась и эта аренда (база недоступна) — истечёт прежняя.
      await this.deps.tasks.beat(task.id, this.id, RETRY_MS).catch(() => {});
      this.log(`задание ${task.kind} ${task.id}: повтор после сбоя через ${RETRY_MS / 1000} с`);
      return;
    }

    if (out.state === 'requeue') {
      await this.deps.tasks.requeue(task.id, this.id, out.delayMs);
      this.log(`задание ${task.kind} ${task.id}: ждёт воркера`);
      queued.emit('queued');
      return;
    }

    if (out.state === 'stopped') {
      // Остановка сервера — задание вернёт в очередь stopTasks; перехваченное уже не наше. Остановившийся без причины
      // обработчик приравнен к отмене: иначе задание вечно ходило бы по кругу.
      if (run.stop === 'shutdown' || run.stop === 'lost') return;
      await settleTask(this.deps, handler, task, this.id, { state: 'cancelled', progress: out.progress }, this.log);
      return;
    }
    if (run.stop === 'lost') return;
    await settleTask(this.deps, handler, task, this.id, out, this.log);
  }

  /** Прерывает задание, если оно идёт в этом процессе (отмена владельцем — не ждать продления аренды). */
  abort(id: string) {
    const run = this.active.get(id);
    if (run) this.halt(run, 'cancel');
  }

  /** Штатная остановка: обработчики прерываются, задания возвращаются в очередь. */
  async stop() {
    this.stopping = true;
    clearInterval(this.poll);
    await this.claimDone;
    const runs = [...this.active.values()];
    for (const run of runs) this.halt(run, 'shutdown');
    await Promise.allSettled(runs.map((r) => r.finished));
    await this.deps.tasks.release(this.id);
  }
}

let runner: Runner | null = null;

/** Запускает исполнитель: один на процесс. Незавершённые задания прошлого запуска подхватываются здесь же. */
export function startTasks(deps: Deps, handlers: readonly TaskHandler[], log: (msg: string) => void) {
  runner = new Runner(deps, handlers, log);
  log(`задания: исполнитель ${runner.id}, слотов ${SLOTS}, виды: ${handlers.map((h) => h.kind).join(', ')}`);
  void runner.tick();
}

/** В очереди появилось задание — взять его, не дожидаясь опроса (и разбудить ждущих воркеров). */
export function wakeTasks() {
  queued.emit('queued');
  void runner?.tick();
}

/** Владелец отменил задание: если оно идёт здесь — прервать сразу. */
export function abortTask(id: string) {
  runner?.abort(id);
}

/** Перед выходом процесса возвращает задания в очередь. */
export async function stopTasks() {
  const r = runner;
  runner = null;
  if (!r) return;
  await r.stop();
}
