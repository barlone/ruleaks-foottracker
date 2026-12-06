import { TaskBusy, type BotNotification, type Task, type TaskEnd, type TaskRepo, type UserNotifier } from '../../ports.ts';

// Очередь длительных заданий в памяти — без [project-db]: перезапуск сервера задания обрывает (как и всё остальное
// хранилище в памяти). Правила те же, что в adapters/postgres/tasks.ts: аренда, запись только своим исполнителем.

interface Stored extends Task {
  plan: unknown;
  runner: string | null;
  leaseUntil: number;
  cancelRequested: boolean;
  dismissed: boolean;
}

const clone = <T,>(v: T): T => structuredClone(v);
const active = (t: Stored) => t.state === 'queued' || t.state === 'running';

function out(t: Stored): Task {
  const { plan: _plan, runner: _runner, leaseUntil: _lease, cancelRequested: _cancel, dismissed: _dismissed, ...task } = t;
  return clone(task);
}

export class MemoryTasks implements TaskRepo {
  /** В порядке постановки. */
  private list: Stored[] = [];

  /** notifier — куда уходит уведомление об итоге (в базе оно пишется вместе с итогом); null — некому. */
  constructor(private notifier: UserNotifier | null) {}

  async create(t: Pick<Task, 'id' | 'kind' | 'ownerId' | 'params' | 'progress'> & { plan: unknown }) {
    if (this.list.some((x) => x.ownerId === t.ownerId && x.kind === t.kind && active(x))) throw new TaskBusy();
    // Завершённые задания этого вида у владельца больше не нужны: страница показывает только последнее.
    this.list = this.list.filter((x) => x.ownerId !== t.ownerId || x.kind !== t.kind);
    const s: Stored = {
      ...clone({ id: t.id, kind: t.kind, ownerId: t.ownerId, params: t.params, progress: t.progress }),
      plan: clone(t.plan),
      state: 'queued', error: null, attempts: 0,
      createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
      runner: null, leaseUntil: 0, cancelRequested: false, dismissed: false,
    };
    this.list.push(s);
    return out(s);
  }

  async latest(ownerId: string, kind: string) {
    const mine = this.list.filter((x) => x.ownerId === ownerId && x.kind === kind);
    const last = mine[mine.length - 1];
    return last && !last.dismissed ? out(last) : null;
  }

  async claim(runner: string, kinds: readonly string[], limit: number, leaseMs: number) {
    const now = Date.now();
    const got: Task[] = [];
    for (const t of this.list) {
      if (got.length >= limit) break;
      if (!kinds.includes(t.kind)) continue;
      const expired = t.state === 'running' && t.leaseUntil < now;
      if (t.state !== 'queued' && !expired) continue;
      if (expired) t.attempts++;
      t.state = 'running';
      t.runner = runner;
      t.leaseUntil = now + leaseMs;
      t.startedAt ??= new Date().toISOString();
      got.push(out(t));
    }
    return got;
  }

  async plan(id: string) {
    return clone(this.list.find((x) => x.id === id)?.plan ?? null);
  }

  private mine(id: string, runner: string): Stored | undefined {
    return this.list.find((x) => x.id === id && x.runner === runner && x.state === 'running');
  }

  async beat(id: string, runner: string, leaseMs: number, progress?: unknown) {
    const t = this.mine(id, runner);
    if (!t) return 'lost';
    t.leaseUntil = Date.now() + leaseMs;
    if (progress !== undefined) {
      t.progress = clone(progress);
      t.attempts = 0;
    }
    return t.cancelRequested ? 'cancel' : 'ok';
  }

  async finish(id: string, runner: string, end: TaskEnd, notify?: BotNotification) {
    const t = this.mine(id, runner);
    if (!t) return false;
    t.state = end.state;
    t.error = end.error;
    t.progress = clone(end.progress);
    t.plan = null;
    t.runner = null;
    t.finishedAt = new Date().toISOString();
    if (notify) await this.notifier?.notify(t.ownerId, notify);
    return true;
  }

  async release(runner: string) {
    for (const t of this.list) {
      if (t.runner !== runner || t.state !== 'running') continue;
      t.runner = null;
      // Задание, которое владелец уже просил отменить, в очередь не возвращается.
      if (!t.cancelRequested) {
        t.state = 'queued';
        continue;
      }
      t.state = 'cancelled';
      t.finishedAt = new Date().toISOString();
      t.plan = null;
    }
  }

  async cancel(id: string, ownerId: string) {
    const t = this.list.find((x) => x.id === id && x.ownerId === ownerId && active(x));
    if (!t) return null;
    t.cancelRequested = true;
    if (t.state === 'running') return 'requested';
    t.state = 'cancelled';
    t.finishedAt = new Date().toISOString();
    t.plan = null;
    return 'cancelled';
  }

  async dismiss(id: string, ownerId: string) {
    const t = this.list.find((x) => x.id === id && x.ownerId === ownerId && !active(x) && !x.dismissed);
    if (!t) return false;
    t.dismissed = true;
    return true;
  }
}
