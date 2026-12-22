import { alert, errorLine } from '../alerting.ts';
import { TaskLost, type Deps, type Task, type WorkerRecord } from '../ports.ts';
import { LEASE_MS, MAX_ATTEMPTS, RETRY_MS, TOO_MANY_ATTEMPTS, settleTask, waitQueued, wakeTasks } from './runner.ts';
import { isStepRun, type StepHandler, type StepRun, type StepUnit } from './steps.ts';

// Задания у внешних воркеров (маршруты /worker/v1 — worker-api.ts). Воркер исполняет только шаг — «выполни работу
// и верни результат»; всё остальное делает сайт, здесь: захват задания на имя воркера, выдача шагов, применение
// результатов (StepRun.apply: свёртка, запись, ход), продление аренды, отмена и итог — по тем же правилам очереди,
// что у исполнителя сайта (tasks/runner.ts).
//   • имя исполнителя — worker:<id воркера>:<запуск>: «запуск» воркер придумывает при старте процесса, поэтому после
//     его перезапуска прежние задания ему не принадлежат — их аренда истечёт, и задания подхватят заново;
//   • состояние идущего задания (StepRun) живёт в памяти сайта; после перезапуска сайта оно открывается заново по
//     первому же обращению воркера — задание в базе по-прежнему записано на него;
//   • результат шага применяется один раз: повтор уже применённого шага (ответ сайта не дошёл) просто получает
//     следующий шаг;
//   • личный воркер получает только задания своего владельца, общий — любые.

/** Воркер «на связи», если обращался не позже этого (ждущий claim отвечает каждые ~25 с). */
export const WORKER_ONLINE_MS = 60_000;
/** Сколько длинный опрос claim ждёт задания, прежде чем ответить «пусто». Меньше таймаутов прокси (nginx — 60 с). */
const CLAIM_WAIT_MS = 25_000;
/** Как часто ждущий claim заглядывает в очередь сам: задание с истёкшей арендой события не даёт. */
const CLAIM_RECHECK_MS = 5_000;
/** Состояние задания, к которому воркер не обращался дольше этого, забывается (откроется заново при обращении). */
const RUN_IDLE_MS = 10 * 60_000;

/** Задание для воркера: вид работы, что нужно на всё задание и первый шаг. */
export interface WorkerJob {
  taskId: string;
  capability: string;
  context: unknown;
  unit: StepUnit;
}

/** Ответ воркеру по заданию: работать дальше (unit — следующий шаг), задание кончилось, отменено или уже не его. */
export type WorkerReply = { state: 'continue'; unit?: StepUnit } | { state: 'done' } | { state: 'cancel' } | { state: 'lost' };

interface Entry {
  runner: string;
  task: Task;
  handler: StepHandler;
  run: StepRun;
  touched: number;
}

export class RemoteTasks {
  private handlers = new Map<string, StepHandler>();
  private entries = new Map<string, Entry>();
  /**
   * Задания, которые их нынешний исполнитель точно не ведёт (сайт сам ответил ему «потеряно» или задание не открылось)
   * либо уже ждал лишнюю аренду (см. claim): вторично взятое им же выдаётся сразу. Задание → исполнитель и когда.
   */
  private idle = new Map<string, { runner: string; at: number }>();
  /** Обращения по одному заданию идут по очереди. */
  private chains = new Map<string, Promise<unknown>>();

  constructor(private deps: Deps, handlers: readonly StepHandler[], private log: (msg: string) => void) {
    for (const h of handlers) if (h.remote) this.handlers.set(h.kind, h);
    setInterval(() => this.sweep(), 60_000).unref();
  }

  private sweep() {
    const old = Date.now() - RUN_IDLE_MS;
    for (const [id, e] of this.entries) if (e.touched < old) this.entries.delete(id);
    for (const [id, x] of this.idle) if (x.at < old) this.idle.delete(id);
  }

  private markIdle(taskId: string, runner: string) {
    this.idle.set(taskId, { runner, at: Date.now() });
  }

  private runner(worker: WorkerRecord, boot: string): string {
    return `worker:${worker.id}:${boot}`;
  }

  private serial<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(taskId) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    this.chains.set(taskId, tail);
    void tail.then(() => {
      if (this.chains.get(taskId) === tail) this.chains.delete(taskId);
    });
    return run;
  }

  private async settle(e: Entry, out: { state: 'done' | 'failed' | 'cancelled'; error?: string | null; progress: unknown }) {
    this.entries.delete(e.task.id);
    await settleTask(this.deps, e.handler, e.task, e.runner, out, this.log);
  }

  /** Готовит захваченное задание: открывает его и берёт первый шаг. null — задание тут же и закончилось. */
  private async begin(task: Task, runner: string): Promise<WorkerJob | null> {
    const handler = this.handlers.get(task.kind)!;
    if (task.attempts > MAX_ATTEMPTS) {
      await settleTask(this.deps, handler, task, runner, { state: 'failed', error: TOO_MANY_ATTEMPTS, progress: task.progress }, this.log);
      return null;
    }
    const run = await handler.open(task);
    if (!isStepRun(run)) {
      await settleTask(this.deps, handler, task, runner, run, this.log);
      return null;
    }
    const e: Entry = { runner, task, handler, run, touched: Date.now() };
    const denied = await run.authorize();
    if (denied) {
      await this.settle(e, denied);
      return null;
    }
    const unit = run.next();
    if (!unit) {
      await this.settle(e, { state: 'done', progress: run.progress() });
      return null;
    }
    this.entries.set(task.id, e);
    return { taskId: task.id, capability: handler.capability, context: run.context, unit };
  }

  /** Задание в памяти или, после перезапуска сайта, открытое заново; null — оно не этого исполнителя. */
  private async entry(taskId: string, runner: string): Promise<Entry | null> {
    const e = this.entries.get(taskId);
    if (e?.runner === runner) {
      e.touched = Date.now();
      return e;
    }
    const task = await this.deps.tasks.get(taskId);
    const handler = task && this.handlers.get(task.kind);
    if (!task || !handler || task.state !== 'running' || task.runner !== runner) return null;
    const run = await handler.open(task);
    if (!isStepRun(run)) {
      await settleTask(this.deps, handler, task, runner, run, this.log);
      return null;
    }
    const fresh: Entry = { runner, task, handler, run, touched: Date.now() };
    this.entries.set(taskId, fresh);
    this.idle.delete(taskId);
    return fresh;
  }

  /**
   * Захват заданий для воркера: до free штук тех видов, чью работу он умеет. Длинный опрос — ждёт задания до
   * CLAIM_WAIT_MS; gone() — воркер отключился, ждать больше некого.
   */
  async claim(worker: WorkerRecord, boot: string, free: number, gone: () => boolean): Promise<WorkerJob[]> {
    const kinds = [...this.handlers.values()].filter((h) => worker.capabilities.includes(h.capability)).map((h) => h.kind);
    if (!kinds.length || free <= 0) return [];
    const runner = this.runner(worker, boot);
    const deadline = Date.now() + CLAIM_WAIT_MS;
    for (;;) {
      // Воркер отключился за время ожидания — задание не захватывается: оно стояло бы за ним до конца аренды.
      if (gone()) return [];
      const tasks = await this.deps.tasks.claim(runner, kinds, free, LEASE_MS, { ownerId: worker.ownerId });
      // Привязку могли отозвать, пока запрос ждал: проверяется после захвата и до открытия задания — в нём токен
      // шлюза владельца. Захваченное сразу возвращается в очередь.
      if (tasks.length && !(await this.deps.workers.get(worker.id))) {
        await this.release(worker, boot);
        return [];
      }
      const jobs: WorkerJob[] = [];
      for (const task of tasks) {
        // Своё же задание с истёкшей арендой, а воркер на связи по нему (база была недоступна дольше аренды):
        // захват аренду продлил, второй раз то же задание воркеру не выдаётся — он вёл бы его дважды.
        const mine = this.entries.get(task.id);
        if (mine?.runner === runner && Date.now() - mine.touched < LEASE_MS) continue;
        // То же после долгого перезапуска сайта: в памяти о задании ничего нет, но числилось оно за этим же запуском
        // воркера — скорее всего он его и ведёт. Ждём ещё одну аренду: ведёт — продлит, нет — получит при новом захвате.
        if (!mine && task.prevRunner === runner && this.idle.get(task.id)?.runner !== runner) {
          this.markIdle(task.id, runner);
          this.log(`задание ${task.kind} ${task.id}: аренда воркера «${worker.name}» истекала — ждём, ведёт ли он его`);
          continue;
        }
        this.idle.delete(task.id);
        this.log(`задание ${task.kind} ${task.id}: взял воркер «${worker.name}»${task.attempts ? ` (после сбоя исполнителя, подряд: ${task.attempts})` : ''}`);
        try {
          const job = await this.serial(task.id, () => this.begin(task, runner));
          if (job) jobs.push(job);
        } catch (e) {
          // Задание останется за воркером без шага: аренда истечёт, его подхватят заново.
          this.markIdle(task.id, runner);
          this.log(`задание ${task.kind} ${task.id}: не открылось — ${errorLine(e)}`);
          alert(`task:${task.kind}`, `Задание ${task.kind} не открылось для воркера: ${errorLine(e)}`);
        }
      }
      const left = deadline - Date.now();
      if (jobs.length || left <= 0 || gone()) return jobs;
      await waitQueued(Math.min(left, CLAIM_RECHECK_MS));
    }
  }

  /** Результат шага от воркера: применить, записать ход, выдать следующий шаг. */
  result(worker: WorkerRecord, boot: string, taskId: string, seq: number, result: unknown): Promise<WorkerReply> {
    const runner = this.runner(worker, boot);
    return this.serial(taskId, async (): Promise<WorkerReply> => {
      const e = await this.entry(taskId, runner);
      if (!e) return { state: 'lost' };
      const denied = await e.run.authorize();
      if (denied) {
        await this.settle(e, denied);
        return { state: 'done' };
      }
      const expected = e.run.next();
      if (!expected) {
        await this.settle(e, { state: 'done', progress: e.run.progress() });
        return { state: 'done' };
      }
      // Не тот шаг: повтор уже применённого (ответ не дошёл) или воркер сбился — отдаём тот, что ждём.
      if (seq !== expected.seq) return { state: 'continue', unit: expected };

      let end;
      try {
        end = await e.run.apply(seq, result);
      } catch (err) {
        if (err instanceof TaskLost) {
          this.entries.delete(taskId);
          return { state: 'lost' };
        }
        this.log(`задание ${e.task.kind} ${taskId}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        alert(`task:${e.task.kind}`, `Задание ${e.task.kind} прервалось (шаг от воркера): ${errorLine(err)}`);
        // Сбой применения (чаще всего — один неудавшийся запрос к базе) — не итог, как и у исполнителя сайта:
        // задание забывается здесь и с короткой арендой ждёт нового захвата (attempts + 1), шаг повторится.
        this.entries.delete(taskId);
        this.markIdle(taskId, runner);
        await this.deps.tasks.beat(taskId, runner, RETRY_MS).catch(() => {});
        return { state: 'lost' };
      }
      if (end) {
        await this.settle(e, end);
        return { state: 'done' };
      }
      const beat = await this.deps.tasks.beat(taskId, runner, LEASE_MS, e.run.progress());
      if (beat === 'lost') {
        this.entries.delete(taskId);
        return { state: 'lost' };
      }
      if (beat === 'cancel') {
        await this.settle(e, { state: 'cancelled', progress: e.run.progress() });
        return { state: 'cancel' };
      }
      const revoked = await e.run.authorize();
      if (revoked) {
        await this.settle(e, revoked);
        return { state: 'done' };
      }
      const unit = e.run.next();
      if (!unit) {
        await this.settle(e, { state: 'done', progress: e.run.progress() });
        return { state: 'done' };
      }
      return { state: 'continue', unit };
    });
  }

  /** Продление аренды, пока воркер занят шагом; здесь же он узнаёт об отмене. */
  beat(worker: WorkerRecord, boot: string, taskId: string): Promise<WorkerReply> {
    const runner = this.runner(worker, boot);
    return this.serial(taskId, async (): Promise<WorkerReply> => {
      // Воркер на связи по этому заданию — даже если продление сейчас не пройдёт (см. claim).
      const held = this.entries.get(taskId);
      if (held?.runner === runner) held.touched = Date.now();
      const beat = await this.deps.tasks.beat(taskId, runner, LEASE_MS);
      if (beat === 'ok') {
        this.idle.delete(taskId);
        return { state: 'continue' };
      }
      const e = this.entries.get(taskId);
      if (beat === 'lost') {
        if (e?.runner === runner) this.entries.delete(taskId);
        return { state: 'lost' };
      }
      // Отмена владельцем: итог — с ходом на последний применённый шаг.
      const known = e?.runner === runner ? e : await this.entry(taskId, runner);
      if (known) await this.settle(known, { state: 'cancelled', progress: known.run.progress() });
      return { state: 'cancel' };
    });
  }

  /** Воркер останавливается штатно (или его привязка отозвана): его задания — обратно в очередь, сайт может взять их сразу. */
  async release(worker: WorkerRecord, boot: string): Promise<void> {
    const runner = this.runner(worker, boot);
    for (const [id, e] of this.entries) if (e.runner === runner) this.entries.delete(id);
    await this.deps.tasks.release(runner);
    wakeTasks();
    this.log(`воркер «${worker.name}» больше не работает: его задания возвращены в очередь`);
  }
}
