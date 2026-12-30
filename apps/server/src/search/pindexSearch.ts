import { PINDEX_CLASSES, pindexSearchTexts, type PindexSearchJobView, type PindexSearchText, type SearchPindex, type TgComment, type TgGroup } from '@ft/shared';
import { appConfig } from '../config.ts';
import type { Deps, Task } from '../ports.ts';
import { PINDEX_CAPABILITY } from '../tasks/pindexWork.ts';
import type { StepHandler } from '../tasks/steps.ts';
import { PindexRefused, RatingRun, checkStart, queueRating, workerOnline, type RatingProgress, type SaveEnd } from './pindex.ts';

// Расчёт PIndex по комментариям, найденным поиском в Telegram (меню «⋯» результата, вид «Комментарии»). Отличия от
// расчёта для ячейки списка (search/pindex.ts): тексты берутся из снимка поиска — шлюз не спрашивается, — а сохраняется
// не только сумма, но и оценка каждого комментария (search_jobs.pindex): по ней страница фильтрует.

export const PINDEX_SEARCH_KIND = 'pindex-search';

const NO_ACCESS = 'Доступ изменился — расчёт PIndex остановлен';
const NO_SEARCH = 'Поиск удалён из истории — расчёт PIndex остановлен';

interface Params { searchId: string }
/** marks — оценки обработанных текстов по порядку плана, знак на текст («0»…«6» = −3…3, «.» — нет): ход пишется после каждого шага. */
type Progress = RatingProgress & { marks: string };

const ZERO: Progress = { total: 0, done: 0, rated: 0, sum: 0, marks: '' };
const progressOf = (task: Task): Progress => ({ ...ZERO, ...(task.progress as Partial<Progress> | null) });

const [MIN] = PINDEX_CLASSES;
const MAX = -MIN;
const encode = (cls: number | null) => (cls === null ? '.' : String(Math.min(MAX, Math.max(MIN, cls)) - MIN));

function view(task: Task): PindexSearchJobView {
  const { total, done } = progressOf(task);
  return { id: task.id, state: task.state, searchId: (task.params as Params).searchId, total, done, error: task.error };
}

class SearchRun extends RatingRun<PindexSearchText, Progress> {
  protected async refusal(deps: Deps): Promise<string | null> {
    const user = await deps.users.get(this.task.ownerId);
    return user && (await deps.bot.getAccess(user.tgId)).active ? null : NO_ACCESS;
  }

  protected override note(next: Progress, cls: number | null) {
    next.marks += encode(cls);
  }

  protected async save(next: Progress): Promise<SaveEnd> {
    const marks: SearchPindex['marks'] = {};
    this.items.forEach((x, i) => {
      const c = next.marks[i];
      if (c && c !== '.') marks[x.key] = Number(c) + MIN;
    });
    let found = true;
    const end = await this.deps.atomic({ kind: 'search', userId: this.task.ownerId }, (tx) => this.held(tx, async () => {
      found = await tx.searches.setPindex((this.task.params as Params).searchId, this.task.ownerId, { sum: next.sum, total: next.total, rated: next.rated, marks });
    }));
    return end ?? (found ? null : { error: NO_SEARCH });
  }
}

export function pindexSearchSteps(deps: Deps): StepHandler {
  return {
    kind: PINDEX_SEARCH_KIND,
    capability: PINDEX_CAPABILITY,
    remote: true,
    async open(task) {
      const v = progressOf(task);
      const items = (await deps.tasks.plan(task.id)) as PindexSearchText[] | null;
      if (!Array.isArray(items)) return { state: 'failed', error: 'План расчёта PIndex не найден — запустите расчёт заново', progress: v };
      return new SearchRun(deps, task, items, v);
    },
    exec: async () => {
      throw new Error('работу pindex исполняет только воркер');
    },
  };
}

export async function startPindexSearch(deps: Deps, user: { id: string }, searchId: string): Promise<PindexSearchJobView> {
  const job = await deps.searches.get(searchId, user.id);
  if (!job) throw new PindexRefused('NOT_FOUND');
  // PIndex — оценка одного пользователя: в остальных видах поиска комментарии разных людей или их нет вовсе.
  if (job.section !== 'tg' || job.kind !== 'comments' || job.state !== 'done') throw new PindexRefused('PINDEX_BAD_SEARCH');
  await checkStart(deps, user.id, PINDEX_SEARCH_KIND);
  const res = (job.result as { job?: { comments?: TgComment[] | null; groups?: TgGroup[] | null } } | null)?.job;
  const plan = pindexSearchTexts(res?.comments ?? [], res?.groups ?? []);
  if (!plan.length) throw new PindexRefused('PINDEX_NO_TEXTS');
  const params: Params = { searchId: job.id };
  return view(await queueRating(deps, { kind: PINDEX_SEARCH_KIND, ownerId: user.id, params, plan, progress: { ...ZERO, total: plan.length } }));
}

/** Последний расчёт пользователя и есть ли сейчас кому считать; null — воркеры на сайте выключены. */
export async function currentPindexSearch(deps: Deps, userId: string): Promise<{ available: boolean; job: PindexSearchJobView | null } | null> {
  if (!appConfig.workers.enabled) return null;
  const [available, task] = await Promise.all([workerOnline(deps, userId), deps.tasks.latest(userId, PINDEX_SEARCH_KIND)]);
  return { available, job: task ? view(task) : null };
}
