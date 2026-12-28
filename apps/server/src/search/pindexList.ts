import { LIST_PINDEX, newId, pindexCellId, pindexListPlan, pindexScore, type PindexListItem, type PindexListJobView, type PindexListRequest, type PindexText } from '@ft/shared';
import { errorLine } from '../alerting.ts';
import { can } from '../authz.ts';
import { appConfig, config } from '../config.ts';
import { pindexListNotification } from '../notify/task.ts';
import { TaskBusy, TaskLost, type Deps, type Task } from '../ports.ts';
import { GATEWAY_FAIL_PAUSE_MS } from '../tasks/gatewayWork.ts';
import { PINDEX_CAPABILITY, PindexResult, type PindexWork } from '../tasks/pindexWork.ts';
import { LEASE_MS, abortTask, wakeTasks, type TaskHandler } from '../tasks/runner.ts';
import type { StepEnd, StepFailed, StepHandler, StepRun, StepUnit } from '../tasks/steps.ts';
import { workerName } from './listSearch.ts';
import { PINDEX_BATCH, PindexRefused, loadComments, workerOnline } from './pindex.ts';
import { pause } from './wait.ts';

// Операция «Расчёт PIndex» над списком: то же, что расчёт для одной ячейки (search/pindex.ts), но по всем строкам с
// Telegram ID. Воркер по-прежнему только оценивает тексты; комментарии очередного пользователя сайт берёт у шлюза сам,
// между шагами.
//   • пока комментарии грузятся дольше WAIT_MS, воркер получает пустой шаг (texts: []) и сразу возвращает пустой
//     ответ: аренда продлевается, отмена видна, а запрос воркера к сайту не держится дольше его таймаута;
//   • шаги нумеруются подряд (progress.step), а не по строкам: сколько их будет, заранее неизвестно — total не сообщается;
//   • точка продолжения — пользователь (done): тексты и промежуточная сумма живут в памяти, после сбоя или перезапуска
//     сайта текущий пользователь считается сначала;
//   • сбой на одном пользователе (шлюз, сервис оценки) оставляет его ячейки как есть, расчёт идёт дальше; MAX_FAILS подряд
//     — остановка: сервис недоступен;
//   • воркер пропал — задание не прерывается, а ждёт воркера в очереди (pindexListOnSite).

export const PINDEX_LIST_KIND = 'pindex-list';

const MAX_FAILS = 5;
/** Сколько ответ воркеру ждёт комментариев следующего пользователя (таймаут запроса у воркера — 30 с). */
const WAIT_MS = 10_000;
/** Как часто сайт проверяет задание, ждущее воркера, и сколько такое задание живёт со своего создания. */
const SITE_CHECK_MS = 60 * 60_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;

const NO_RIGHTS = 'Доступ изменился — расчёт PIndex остановлен';
const COLUMNS_CHANGED = 'Колонки списка изменили — расчёт PIndex остановлен';

type Params = PindexListRequest & { listTitle: string };
type Progress = Pick<PindexListJobView, 'total' | 'done' | 'written' | 'empty' | 'errors' | 'lastError' | 'skipped' | 'truncated' | 'current'> & { step: number };

const ZERO: Progress = { total: 0, done: 0, written: 0, empty: 0, errors: 0, lastError: null, skipped: 0, truncated: 0, current: null, step: 0 };
const progressOf = (task: Task): Progress => ({ ...ZERO, ...(task.progress as Partial<Progress> | null) });

function view(task: Task, worker: string | null = null): PindexListJobView {
  const { listId, listTitle, columnId, recalc } = task.params as Params;
  const { step: _step, ...v } = progressOf(task);
  return { id: task.id, state: task.state, listId, listTitle, columnId, recalc, worker, ...v, error: task.error };
}

/** Права и колонки сейчас; строка — почему продолжать нельзя. */
async function refusal(deps: Deps, userId: string, p: PindexListRequest): Promise<string | null> {
  const user = await deps.users.get(userId);
  const list = await deps.lists.head(p.listId);
  if (!user || !(await deps.bot.getAccess(user.tgId)).active || !list || !can(userId, 'edit', list)) return NO_RIGHTS;
  const from = list.columns.find((c) => c.id === p.tgColumnId);
  const to = list.columns.find((c) => c.id === p.columnId);
  return from?.type !== 'tgids' || to?.type !== LIST_PINDEX || to.locked ? COLUMNS_CHANGED : null;
}

/** Строки пользователя, в которые ещё можно писать: ID прежний, а без «пересчитать» — и PIndex пуст. */
async function openRows(deps: Deps, p: PindexListRequest, item: PindexListItem): Promise<string[]> {
  const out: string[] = [];
  for (const id of item.rowIds) {
    const row = await deps.lists.row(p.listId, id);
    if (row && pindexCellId(row, p.tgColumnId) === item.tgid && (p.recalc || !row.cells[p.columnId])) out.push(id);
  }
  return out;
}

type Loaded = { items: PindexText[]; truncated: boolean } | { skip: true } | { error: string };
/** Комментарии пользователя: грузятся или уже есть (got); сумма и число оценённых текстов. */
interface Current { promise: Promise<void>; got: Loaded | null; sum: number; at: number }

class PindexListRun implements StepRun {
  readonly context = {};
  private cur: Current | null = null;
  /** Выданный шаг: не меняется, пока не придёт его результат, — комментарии могли догрузиться за это время. */
  private unit: StepUnit | null = null;
  private fails = 0;

  constructor(private deps: Deps, private task: Task, private items: PindexListItem[], private v: Progress) {}

  private get params() {
    return this.task.params as Params;
  }

  progress(): Progress {
    const got = this.cur?.got;
    return { ...this.v, current: got && 'items' in got ? { done: this.cur!.at, total: got.items.length } : null };
  }

  private async load(item: PindexListItem): Promise<Loaded> {
    let token: string | null | undefined;
    try {
      if (!(await openRows(this.deps, this.params, item)).length) return { skip: true };
      const owner = await this.deps.users.get(this.task.ownerId);
      token = owner && (await this.deps.bot.getApiToken(owner.tgId));
    } catch (e) {
      console.error(`pindex-list ${this.task.id}: ${errorLine(e)}`);
      await pause(GATEWAY_FAIL_PAUSE_MS);
      return { error: 'ошибка на сервере' };
    }
    if (!token) return { error: 'у аккаунта нет токена API' };
    try {
      return await loadComments(this.deps, token, item.tgid, appConfig.api.jobTimeoutMs);
    } catch (e) {
      // Перегрузка шлюза обычно проходит за секунды.
      await pause(GATEWAY_FAIL_PAUSE_MS);
      return { error: (e as Error).message };
    }
  }

  /** Текущий пользователь; его комментарии начинают грузиться при первом обращении. */
  private current(): Current {
    if (!this.cur) {
      const c: Current = { promise: Promise.resolve(), got: null, sum: 0, at: 0 };
      c.promise = this.load(this.items[this.v.done]!).then((got) => {
        c.got = got;
      });
      this.cur = c;
    }
    return this.cur;
  }

  next(): StepUnit | null {
    if (this.unit) return this.unit;
    if (this.v.done >= this.items.length) return null;
    const { got, at } = this.current();
    const texts = got && 'items' in got ? got.items.slice(at, at + PINDEX_BATCH).map((x) => x.text) : [];
    this.unit = { seq: this.v.step, work: { texts, maxFails: 1 } satisfies PindexWork };
    return this.unit;
  }

  async authorize(): Promise<StepFailed | null> {
    const why = await refusal(this.deps, this.task.ownerId, this.params);
    return why ? this.failed(why) : null;
  }

  private failed(error: string): StepFailed {
    return { state: 'failed', error, progress: this.progress() };
  }

  private advance(count: 'empty' | 'skipped' | null) {
    if (count) this.v[count]++;
    this.v.done++;
    this.cur = null;
  }

  /** Пользователя посчитать не удалось; итог — сбоев подряд слишком много. */
  private miss(error: string): StepFailed | null {
    this.v.errors++;
    this.v.lastError = error.slice(0, 300);
    this.advance(null);
    return ++this.fails >= MAX_FAILS ? this.failed(`Расчёт PIndex остановлен: ${this.v.lastError}`) : null;
  }

  async apply(seq: number, result: unknown): Promise<StepEnd | null> {
    if (!this.unit || seq !== this.unit.seq) throw new Error(`pindex-list: неожиданный результат шага ${seq}`);
    const { texts } = this.unit.work as PindexWork;
    // Пустой шаг — ожидание комментариев. После перезапуска сайта за него сойдёт и результат шага, выданного до него.
    const end = texts.length ? await this.rate(texts.length, result) : null;
    if (end === 'cancel') return null;
    this.v.step++;
    this.unit = null;
    return end ?? this.settle();
  }

  private async rate(size: number, result: unknown): Promise<StepFailed | 'cancel' | null> {
    const cur = this.cur!;
    const got = cur.got as { items: PindexText[]; truncated: boolean };
    const { outcomes } = PindexResult.parse(result);
    if (outcomes.length !== size) throw new Error(`pindex-list: ответов ${outcomes.length}, а текстов ${size}`);
    let sum = cur.sum;
    for (const [i, res] of outcomes.entries()) {
      // Неполная сумма выглядела бы итогом: без оценки хотя бы одного текста пользователь не посчитан.
      if (!res?.ok) return this.miss(res ? res.error : 'воркер не оценил комментарий');
      sum += pindexScore(res.class, got.items[cur.at + i]!.boost);
    }
    if (cur.at + size >= got.items.length) {
      const written = await this.write(this.items[this.v.done]!, String(sum));
      if (typeof written !== 'number') return written === 'cancel' ? written : this.failed(written.error);
      this.fails = 0;
      this.v.written += written;
      if (written && got.truncated) this.v.truncated++;
      this.advance(written ? null : 'skipped');
      return null;
    }
    cur.sum = sum;
    cur.at += size;
    return null;
  }

  /** Ждёт комментариев следующего пользователя, но не дольше WAIT_MS; тех, кого считать не по чему, проходит сразу. */
  private async settle(): Promise<StepFailed | null> {
    const until = Date.now() + WAIT_MS;
    while (this.v.done < this.items.length) {
      const cur = this.current();
      const ctrl = new AbortController();
      if (!cur.got) await Promise.race([cur.promise, pause(Math.max(0, until - Date.now()), ctrl.signal).catch(() => {})]);
      ctrl.abort();
      const { got } = cur;
      if (!got) return null;
      if ('error' in got) {
        const end = this.miss(got.error);
        if (end) return end;
      } else if ('skip' in got) this.advance('skipped');
      else if (!got.items.length) {
        // Ноль в ячейке читался бы как «нейтральный»: без комментариев она остаётся как была.
        this.fails = 0;
        this.advance('empty');
      } else return null;
      if (Date.now() >= until) return null;
    }
    return null;
  }

  /** Сколько строк записано; cancel — владелец отменил расчёт (итогом это сделает tasks/remote.ts). */
  private write(item: PindexListItem, value: string): Promise<number | 'cancel' | { error: string }> {
    const p = this.params;
    return this.deps.atomic({ kind: 'lists', ids: [p.listId], userId: this.task.ownerId }, async (tx) => {
      const held = this.task.runner ? await tx.tasks.beat(this.task.id, this.task.runner, LEASE_MS) : 'lost';
      if (held === 'lost') throw new TaskLost();
      if (held === 'cancel') return held;
      const error = await refusal(tx, this.task.ownerId, p);
      if (error) return { error };
      const rows = await openRows(tx, p, item);
      if (rows.length) await tx.lists.setCells(p.listId, rows.map((rowId) => ({ rowId, columnId: p.columnId, value })));
      return rows.length;
    });
  }
}

export function pindexListSteps(deps: Deps): StepHandler {
  return {
    kind: PINDEX_LIST_KIND,
    capability: PINDEX_CAPABILITY,
    remote: true,
    async open(task) {
      const v = progressOf(task);
      const items = (await deps.tasks.plan(task.id)) as PindexListItem[] | null;
      if (!Array.isArray(items)) return { state: 'failed', error: 'План расчёта PIndex не найден — запустите расчёт заново', progress: v };
      return new PindexListRun(deps, task, items, v);
    },
    exec: async () => {
      throw new Error('работу pindex исполняет только воркер');
    },
    notification,
  };
}

const notification: StepHandler['notification'] = (task, end, lang) =>
  pindexListNotification(lang, end.state, end.progress as Progress, (task.params as Params).listId, config.siteUrl);

/**
 * Задание досталось серверу сайта — воркера нет: он перезапускается, занят или выключен. Расчёт бывает часовым, поэтому
 * он возвращается в очередь и ждёт (отменить его можно в любой момент), а не прерывается, как расчёт для одной ячейки.
 */
export const pindexListOnSite: TaskHandler = {
  kind: PINDEX_LIST_KIND,
  notification,
  run: async (task) => (Date.now() - Date.parse(task.createdAt) > MAX_AGE_MS
    ? { state: 'failed', error: 'Расчёт PIndex остановлен: воркер не появился на связи за неделю', progress: task.progress }
    : { state: 'requeue', delayMs: SITE_CHECK_MS }),
};

export async function startPindexList(deps: Deps, user: { id: string; tgId: string }, req: PindexListRequest): Promise<PindexListJobView> {
  const list = await deps.lists.get(req.listId);
  if (!list || !can(user.id, 'read', list)) throw new PindexRefused('NOT_FOUND');
  if (!can(user.id, 'edit', list)) throw new PindexRefused('NO_RIGHTS');
  if (list.columns.find((c) => c.id === req.columnId)?.locked) throw new PindexRefused('LIST_COLUMN_LOCKED');
  if (await refusal(deps, user.id, req)) throw new PindexRefused('PINDEX_BAD_CELL');
  const last = await deps.tasks.latest(user.id, PINDEX_LIST_KIND);
  if (last && (last.state === 'queued' || last.state === 'running')) throw new PindexRefused('PINDEX_BUSY');
  if (!appConfig.workers.enabled || !(await workerOnline(deps, user.id))) throw new PindexRefused('PINDEX_NO_WORKER');
  if (!(await deps.bot.getApiToken(user.tgId))) throw new PindexRefused('NO_API_TOKEN');
  const { items } = pindexListPlan(list.rows, req);
  if (!items.length) throw new PindexRefused('PINDEX_LIST_EMPTY');

  const params: Params = { ...req, listTitle: list.title };
  const task = await deps.tasks.create({
    id: newId(), kind: PINDEX_LIST_KIND, ownerId: user.id, params, plan: items, progress: { ...ZERO, total: items.length }, siteDelayMs: SITE_CHECK_MS,
  }).catch((e: unknown) => {
    throw e instanceof TaskBusy ? new PindexRefused('PINDEX_BUSY') : e;
  });
  wakeTasks();
  return view(task);
}

/** Последний расчёт пользователя и есть ли сейчас кому считать; null — воркеры на сайте выключены. */
export async function currentPindexList(deps: Deps, userId: string): Promise<{ available: boolean; job: PindexListJobView | null } | null> {
  if (!appConfig.workers.enabled) return null;
  const [available, task] = await Promise.all([workerOnline(deps, userId), deps.tasks.latest(userId, PINDEX_LIST_KIND)]);
  return { available, job: task ? view(task, await workerName(deps, task)) : null };
}

async function mine(deps: Deps, id: string): Promise<boolean> {
  return (await deps.tasks.get(id))?.kind === PINDEX_LIST_KIND;
}

/** Отмена: записанное остаётся. */
export async function cancelPindexList(deps: Deps, userId: string, id: string): Promise<boolean> {
  if (!(await mine(deps, id))) return false;
  const r = await deps.tasks.cancel(id, userId);
  if (r === 'requested') abortTask(id);
  return r !== null;
}

export async function dismissPindexList(deps: Deps, userId: string, id: string): Promise<boolean> {
  return (await mine(deps, id)) && deps.tasks.dismiss(id, userId);
}
