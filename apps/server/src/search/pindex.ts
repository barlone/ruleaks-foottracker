import { LIST_PINDEX, newId, pindexCellId, pindexScore, pindexTexts, type PindexJobView, type PindexText, type TgComment, type TgGroup } from '@ft/shared';
import { can } from '../authz.ts';
import { appConfig } from '../config.ts';
import { TaskBusy, TaskLost, type Deps, type Task } from '../ports.ts';
import { PINDEX_CAPABILITY, PindexResult, type PindexWork } from '../tasks/pindexWork.ts';
import { WORKER_ONLINE_MS } from '../tasks/remote.ts';
import { LEASE_MS, abortTask, wakeTasks, type TaskHandler } from '../tasks/runner.ts';
import type { StepEnd, StepFailed, StepHandler, StepRun, StepUnit } from '../tasks/steps.ts';
import { waitDone } from './wait.ts';

// Расчёт PIndex пользователя Telegram для ячейки списка (меню ячейки с Telegram ID → колонка PIndex той же строки).
// Комментарии сайт берёт у шлюза при запуске (comments.get токеном пользователя), тексты порциями оценивает воркер
// (работа вида pindex), оценки складывает и пишет в ячейку сайт. Правила — @ft/shared pindex.ts.
//   params   — ячейка: список, строка, колонка Telegram ID и колонка PIndex, сам ID;
//   plan     — тексты комментариев с поправками их групп;
//   progress — сумма и счётчики; done — он же точка продолжения.
// Сбой оценки хотя бы одного текста — расчёт остановлен, в ячейку ничего не пишется: неполная сумма выглядела бы итогом.
// Сервер сайта эту работу не умеет: его обработчик (pindexOnSite) только завершает ошибкой задание, которое не взял ни
// один воркер или которое воркер бросил, — иначе оно осталось бы незавершённым и не дало бы запустить следующее.

export const PINDEX_KIND = 'pindex';

/** Отказ запустить: код для страницы (lib/errors.ts). */
export class PindexRefused extends Error {}

/** Текстов в шаге: и тяжёлая модель успевает за секунды — ход на странице движется, отмена не ждёт долго. */
export const PINDEX_BATCH = 10;
/** Сколько задание ждёт воркера в очереди: он на связи, но может быть занят другим заданием. */
const WORKER_WAIT_MS = 60_000;
/** Сколько ждать комментариев от шлюза: запрос страницы не должен пережить таймаут прокси (60 с). */
const COMMENTS_WAIT_MS = 45_000;

const NO_WORKER = 'Расчёт PIndex не выполнен: воркер занят другим заданием или пропал со связи';
const NO_RIGHTS = 'Доступ изменился — расчёт PIndex остановлен';
const CELL_CHANGED = 'Строку или колонки списка изменили — расчёт PIndex остановлен';

interface Params { listId: string; rowId: string; tgColumnId: string; columnId: string; tgid: string }
/** Ход расчёта любого вида: сколько текстов всего, обработано и оценено, сумма. */
export type RatingProgress = Pick<PindexJobView, 'total' | 'done' | 'rated' | 'sum'>;
type Progress = RatingProgress & Pick<PindexJobView, 'truncated' | 'value'>;

const ZERO: Progress = { total: 0, done: 0, rated: 0, sum: 0, truncated: false, value: null };
const progressOf = (task: Task): Progress => ({ ...ZERO, ...(task.progress as Partial<Progress> | null) });

function view(task: Task): PindexJobView {
  const { listId, rowId, columnId, tgid } = task.params as Params;
  return { id: task.id, state: task.state, listId, rowId, columnId, tgid, ...progressOf(task), error: task.error };
}

/** Можно ли ещё писать итог: права, колонки и сам Telegram ID в строке; строка — почему нельзя. */
async function refusal(deps: Deps, userId: string, p: Params): Promise<string | null> {
  const user = await deps.users.get(userId);
  const list = await deps.lists.head(p.listId);
  if (!user || !(await deps.bot.getAccess(user.tgId)).active || !list || !can(userId, 'edit', list)) return NO_RIGHTS;
  const from = list.columns.find((c) => c.id === p.tgColumnId);
  const to = list.columns.find((c) => c.id === p.columnId);
  if (from?.type !== 'tgids' || to?.type !== LIST_PINDEX || to.locked) return CELL_CHANGED;
  const row = await deps.lists.row(p.listId, p.rowId);
  return row && pindexCellId(row, from.id) === p.tgid ? null : CELL_CHANGED;
}

/** Оценка готового набора текстов порциями: итог пишется один раз, когда оценены все. Куда — решает наследник. */
export abstract class RatingRun<T extends PindexText, P extends RatingProgress> implements StepRun {
  readonly context = {};

  constructor(protected deps: Deps, protected task: Task, protected items: T[], protected v: P) {}

  /** Почему продолжать нельзя; null — можно. */
  protected abstract refusal(deps: Deps): Promise<string | null>;
  /** Оценка очередного текста — в ход. */
  protected note(_next: P, _cls: number | null): void {}
  /** Все тексты оценены: записать итог (повтор после сбоя пишет то же). */
  protected abstract save(next: P): Promise<SaveEnd>;

  progress(): P {
    return { ...this.v };
  }

  private batch(): T[] {
    return this.items.slice(this.v.done, this.v.done + PINDEX_BATCH);
  }

  next(): StepUnit | null {
    const texts = this.batch().map((x) => x.text);
    if (!texts.length) return null;
    return {
      seq: Math.floor(this.v.done / PINDEX_BATCH), total: Math.ceil(this.items.length / PINDEX_BATCH),
      work: { texts, maxFails: 1 } satisfies PindexWork,
    };
  }

  private failed(error: string): StepFailed {
    return { state: 'failed', error, progress: this.progress() };
  }

  async authorize(): Promise<StepFailed | null> {
    const why = await this.refusal(this.deps);
    return why ? this.failed(why) : null;
  }

  async apply(seq: number, result: unknown): Promise<StepEnd | null> {
    const batch = this.batch();
    if (!batch.length || seq !== Math.floor(this.v.done / PINDEX_BATCH)) throw new Error(`pindex: неожиданный результат шага ${seq}`);
    const { outcomes } = PindexResult.parse(result);
    if (outcomes.length !== batch.length) throw new Error(`pindex: ответов ${outcomes.length}, а текстов ${batch.length}`);
    const next = this.progress();
    for (const [i, res] of outcomes.entries()) {
      if (!res?.ok) return this.failed(`Расчёт PIndex остановлен: ${res ? res.error.slice(0, 300) : 'воркер не оценил комментарий'}`);
      next.sum += pindexScore(res.class, batch[i]!.boost);
      if (res.class !== null) next.rated++;
      this.note(next, res.class);
    }
    next.done += batch.length;
    if (next.done >= this.items.length) {
      const end = await this.save(next);
      if (end && end !== 'cancel') return this.failed(end.error);
    }
    this.v = next;
    return null;
  }

  /**
   * Запись итога в транзакции tx. Задание могли перехватить или закончить, пока воркер молчал: писать он уже не вправе.
   * Продление, а не hold: оно так же держит строку задания до конца транзакции, но видит и отмену.
   */
  protected async held(tx: Deps, write: () => Promise<void>): Promise<SaveEnd> {
    const held = this.task.runner ? await tx.tasks.beat(this.task.id, this.task.runner, LEASE_MS) : 'lost';
    if (held === 'lost') throw new TaskLost();
    if (held === 'cancel') return held;
    const error = await this.refusal(tx);
    if (error) return { error };
    await write();
    return null;
  }
}

/** error — почему писать нельзя; cancel — владелец отменил расчёт (итогом задания это сделает tasks/remote.ts). */
export type SaveEnd = { error: string } | 'cancel' | null;

/** Итог — в ячейку списка. */
class CellRun extends RatingRun<PindexText, Progress> {
  protected refusal(deps: Deps) {
    return refusal(deps, this.task.ownerId, this.task.params as Params);
  }

  protected async save(next: Progress): Promise<SaveEnd> {
    const p = this.task.params as Params;
    const value = String(next.sum);
    const end = await this.deps.atomic({ kind: 'lists', ids: [p.listId], userId: this.task.ownerId }, (tx) =>
      this.held(tx, () => tx.lists.setCells(p.listId, [{ rowId: p.rowId, columnId: p.columnId, value }]).then(() => {})));
    if (!end) next.value = value;
    return end;
  }
}

/** Шаги для воркеров (tasks/remote.ts). */
export function pindexSteps(deps: Deps): StepHandler {
  return {
    kind: PINDEX_KIND,
    capability: PINDEX_CAPABILITY,
    remote: true,
    async open(task) {
      const v = progressOf(task);
      const items = (await deps.tasks.plan(task.id)) as PindexText[] | null;
      if (!Array.isArray(items)) return { state: 'failed', error: 'План расчёта PIndex не найден — запустите расчёт заново', progress: v };
      return new CellRun(deps, task, items, v);
    },
    exec: async () => {
      throw new Error('работу pindex исполняет только воркер');
    },
  };
}

/** Обработчик сервера сайта: задание досталось ему — значит, воркера нет. */
export const ratingOnSite = (kind: string): TaskHandler => ({
  kind,
  run: async (task) => ({ state: 'failed', error: NO_WORKER, progress: task.progress }),
});
export const pindexOnSite = ratingOnSite(PINDEX_KIND);

export const workerOnline = (deps: Deps, userId: string) => deps.workers.online(userId, PINDEX_CAPABILITY, WORKER_ONLINE_MS);

/** Комментарии пользователя Telegram из шлюза. Ответ «забирает» новое у отслеживаемого, как и обычный поиск. */
export async function loadComments(deps: Deps, token: string, tgid: string, timeoutMs: number) {
  const first = await deps.gateway.start(token, '/tgcmnts/v1/comments.get', { tgid });
  const body = (await waitDone(deps.gateway, token, 'tgcmnts', first, timeoutMs)) as { job?: { comments?: TgComment[] | null; groups?: TgGroup[] | null; truncated?: unknown } } | null;
  return { items: pindexTexts(body?.job?.comments ?? [], body?.job?.groups ?? []), truncated: body?.job?.truncated === true };
}

/** Быстрые отказы до всякой работы; от двух одновременных запусков защищает сама очередь (TaskBusy). */
export async function checkStart(deps: Deps, userId: string, kind: string): Promise<void> {
  const last = await deps.tasks.latest(userId, kind);
  if (last && (last.state === 'queued' || last.state === 'running')) throw new PindexRefused('PINDEX_BUSY');
  if (!appConfig.workers.enabled || !(await workerOnline(deps, userId))) throw new PindexRefused('PINDEX_NO_WORKER');
}

/** Задание — в очередь: воркеру — сразу, серверу сайта (ratingOnSite) — если за WORKER_WAIT_MS его никто не взял. */
export async function queueRating(deps: Deps, t: Pick<Task, 'kind' | 'ownerId' | 'params' | 'progress'> & { plan: unknown }): Promise<Task> {
  const task = await deps.tasks.create({ id: newId(), ...t, siteDelayMs: WORKER_WAIT_MS }).catch((e: unknown) => {
    throw e instanceof TaskBusy ? new PindexRefused('PINDEX_BUSY') : e;
  });
  wakeTasks();
  setTimeout(wakeTasks, WORKER_WAIT_MS + 500).unref();
  return task;
}

export async function startPindex(deps: Deps, user: { id: string; tgId: string }, input: Omit<Params, 'tgid'>): Promise<PindexJobView> {
  const list = await deps.lists.head(input.listId);
  if (!list || !can(user.id, 'read', list)) throw new PindexRefused('NOT_FOUND');
  if (!can(user.id, 'edit', list)) throw new PindexRefused('NO_RIGHTS');
  if (list.columns.find((c) => c.id === input.columnId)?.locked) throw new PindexRefused('LIST_COLUMN_LOCKED');
  const from = list.columns.find((c) => c.id === input.tgColumnId);
  const row = await deps.lists.row(input.listId, input.rowId);
  const tgid = row && from?.type === 'tgids' ? pindexCellId(row, from.id) : '';
  if (!tgid) throw new PindexRefused('PINDEX_BAD_CELL');
  const params: Params = { ...input, tgid };
  if (await refusal(deps, user.id, params)) throw new PindexRefused('PINDEX_BAD_CELL');

  await checkStart(deps, user.id, PINDEX_KIND);
  const token = await deps.bot.getApiToken(user.tgId);
  if (!token) throw new PindexRefused('NO_API_TOKEN');

  const { items, truncated } = await loadComments(deps, token, tgid, COMMENTS_WAIT_MS).catch((e: unknown) => {
    throw new PindexRefused(`PINDEX_COMMENTS: ${(e as Error).message}`);
  });
  // Нет комментариев — нет и оценки: ноль в ячейке читался бы как «нейтральный».
  if (!items.length) throw new PindexRefused('PINDEX_NO_COMMENTS');
  const progress: Progress = { ...ZERO, total: items.length, truncated };
  return view(await queueRating(deps, { kind: PINDEX_KIND, ownerId: user.id, params, plan: items, progress }));
}

/** Последний расчёт пользователя и есть ли сейчас кому считать; null — воркеры на сайте выключены. */
export async function currentPindex(deps: Deps, userId: string): Promise<{ available: boolean; job: PindexJobView | null } | null> {
  if (!appConfig.workers.enabled) return null;
  const [available, task] = await Promise.all([workerOnline(deps, userId), deps.tasks.latest(userId, PINDEX_KIND)]);
  return { available, job: task ? view(task) : null };
}

export async function cancelPindex(deps: Deps, userId: string, id: string, kind = PINDEX_KIND): Promise<boolean> {
  const task = await deps.tasks.get(id);
  if (task?.kind !== kind) return false;
  const r = await deps.tasks.cancel(id, userId);
  if (r === 'requested') abortTask(id);
  return r !== null;
}
