import { createHash } from 'node:crypto';
import {
  LIST_MAX_ROWS, aggregateLeakTuples, chosenListVariants, findKind, listChecksProblem, listConditionValid, listMarkColumns, listResultColumns, listRowPasses,
  newId,
  planListRows, rawSearchPath, searchParams,
  type LeakCard, type ListResultColumn, type ListRow, type ListSearchJobView, type ListSearchRequest, type PlannedListRow,
} from '@ft/shared';
import { can } from '../authz.ts';
import { appConfig, config } from '../config.ts';
import { listSearchNotification } from '../notify/task.ts';
import { TaskBusy, type Deps, type Task } from '../ports.ts';
import {
  GATEWAY_BAD_PARAMS, GatewayResult, execGatewayWork, gatewayContext,
  type GatewayCall, type GatewayContext, type GatewayWork,
} from '../tasks/gatewayWork.ts';
import { WORKER_ONLINE_MS } from '../tasks/remote.ts';
import { abortTask, wakeTasks } from '../tasks/runner.ts';
import type { StepEnd, StepFailed, StepHandler, StepRun, StepUnit } from '../tasks/steps.ts';

// «Поиск списком»: для каждой отобранной строки исходного списка — поиски по выбранным вариантам (простой поиск
// шлюза, без снимков в истории), записи всех утечек сворачиваются в строки (aggregateLeakTuples в @ft/shared) и
// сразу дописываются в список результатов — остановленный поиск ничего из найденного не теряет.
// Это длительное задание (шлюз пропускает запрос в секунду, список в десятки тысяч строк — это часы): оно лежит в
// очереди заданий (TaskRepo, вид list-search) и исполняется по шагам (tasks/steps.ts): шаг — все поиски одной строки
// исходного списка. Запросы шага выполняет сервер сайта или внешний воркер (работа вида gateway), а свёртку, фильтр,
// запись строк и ход — всегда сайт (ListSearchRun.apply). Перезапуск сервера задание не обрывает: ход записывается
// после каждой строки исходного списка, задание продолжается со следующей.
//   params   — принятый запрос, названия списков и колонки результата на момент запуска;
//   plan     — снимок отобранных строк исходного списка с их поисками: правки списка на идущий поиск не влияют;
//   progress — счётчики страницы; done — он же номер следующей строки плана.
// Строка, на которой задание оборвалось, после продолжения ищется заново: id строк результата выводятся из
// (задание, строка, номер), вставка с занятым id ничего не добавляет — дублей нет.
// У пользователя — одно незавершённое задание (правило очереди), лишние ждут свободного слота исполнителя.

export const LIST_SEARCH_KIND = 'list-search';

/** Отказ запустить: код для страницы (lib/errors.ts). */
export class ListSearchRefused extends Error {}

/** Столько ошибок шлюза подряд — он недоступен или токен не принят: задание останавливается. */
const MAX_FAILS_IN_ROW = 5;
/** Сколько сайт ждёт воркера, прежде чем взять задание сам: фора воркеру владельца (или общему), когда он на связи. */
const WORKER_HEAD_START_MS = 30_000;
/** Что должен уметь исполнитель шага. */
const CAPABILITY = 'gateway';

/** tasks.params задания. */
interface Params {
  req: ListSearchRequest;
  sourceTitle: string;
  targetTitle: string;
  /** Колонки списка результатов, которые заполняет поиск, — как они были при запуске. */
  cols: ListResultColumn[];
}

/** tasks.progress задания: счётчики страницы. */
type Progress = Pick<ListSearchJobView, 'total' | 'done' | 'lastRow' | 'found' | 'written' | 'skipped' | 'rejected' | 'marked' | 'errors'>;

const ZERO: Progress = { total: 0, done: 0, lastRow: null, found: 0, written: 0, skipped: 0, rejected: 0, marked: 0, errors: 0 };

const progressOf = (task: Task): Progress => ({ ...ZERO, ...(task.progress as Partial<Progress> | null) });

/** Имя воркера, который исполняет задание; null — его исполняет сервер сайта (или никто). */
async function workerName(deps: Deps, task: Task): Promise<string | null> {
  const id = task.runner?.startsWith('worker:') ? task.runner.split(':')[1] : undefined;
  return id ? ((await deps.workers.get(id))?.name ?? null) : null;
}

function view(task: Task, worker: string | null = null): ListSearchJobView {
  const p = task.params as Params;
  return {
    id: task.id, state: task.state, worker,
    sourceId: p.req.sourceId, sourceTitle: p.sourceTitle, targetId: p.req.targetId, targetTitle: p.targetTitle,
    ...progressOf(task),
    error: task.error,
    startedAt: task.createdAt, finishedAt: task.finishedAt,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * id строки результата — из задания, номера строки исходного списка и номера найденной строки: повтор строки после
 * сбоя даёт те же id, и вставка их пропускает. По форме это UUID v7 с временем постановки задания (строки одного
 * поиска лежат в индексе рядом), вместо случайных битов — хэш.
 */
function resultRowId(task: Task, pos: number, n: number): string {
  const b = createHash('sha256').update(`${task.id}:${pos}:${n}`).digest().subarray(0, 16);
  let t = Date.parse(task.createdAt);
  for (let i = 5; i >= 0; i--) {
    b[i] = t % 256;
    t = Math.floor(t / 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Записи утечек из ответа шлюза. Ответ приходит и от воркера, поэтому форма проверяется. */
function leaksOf(body: unknown): LeakCard[] {
  const leaks = (body as { job?: { leaks?: unknown } } | null)?.job?.leaks;
  if (leaks == null) return [];
  if (!Array.isArray(leaks)) throw new Error('ответ шлюза: leaks — не массив');
  for (const card of leaks as Partial<LeakCard>[]) {
    const tuples = card?.tuples;
    if (typeof card?.leak !== 'string' || (tuples !== undefined && (!Array.isArray(tuples) || tuples.some((t) => typeof t !== 'object' || t === null)))) {
      throw new Error('ответ шлюза: запись утечки неожиданной формы');
    }
  }
  return leaks as LeakCard[];
}

/** Идущее задание: строки плана, ход и запись найденного. Шаг seq — строка плана с этим номером. */
class ListSearchRun implements StepRun {
  readonly context: GatewayContext;
  /** Сбоев шлюза подряд (по всем строкам). */
  fails = 0;

  constructor(
    private deps: Deps, private task: Task, token: string, private rows: PlannedListRow[],
    private v: Progress,
    /** Сколько строк сейчас в списке результатов (предел — LIST_MAX_ROWS). */
    private targetRows: number,
  ) {
    this.context = gatewayContext(token);
  }

  progress(): Progress {
    return { ...this.v };
  }

  next(): StepUnit | null {
    const row = this.rows[this.v.done];
    if (!row) return null;
    const calls = row.queries.map((q): GatewayCall | null => {
      const kind = findKind(q.kind);
      return kind ? { path: rawSearchPath(kind, q.value), params: searchParams(kind, q.value), poll: '/ruleaks/v1/job.results' } : null;
    });
    return { seq: this.v.done, work: { calls, maxFails: MAX_FAILS_IN_ROW - this.fails } satisfies GatewayWork };
  }

  async apply(seq: number, result: unknown): Promise<StepEnd | null> {
    const { deps, task, v } = this;
    const { req, cols } = task.params as Params;
    const row = this.rows[seq];
    if (seq !== v.done || !row) throw new Error(`результат шага ${seq}, а ожидается ${v.done}`);
    const { outcomes } = GatewayResult.parse(result);
    const failed = (error: string): StepFailed => ({ state: 'failed', error, progress: this.progress() });

    const leaks: LeakCard[] = [];
    // Все ли поиски строки дали ответ: после сбоя шлюза найденное по строке неполно, и «обработано» ей не ставится.
    // Отказ «неверные параметры» сбоем не считается — повтор ничего не изменит.
    let complete = true;
    for (let i = 0; i < row.queries.length; i++) {
      const res = outcomes[i] ?? { ok: false as const, error: `неизвестный вид поиска ${row.queries[i]!.kind}`, code: GATEWAY_BAD_PARAMS };
      if (res.ok) {
        leaks.push(...leaksOf(res.body));
        this.fails = 0;
        continue;
      }
      v.errors++;
      if (res.code === GATEWAY_BAD_PARAMS) continue;
      complete = false;
      if (++this.fails >= MAX_FAILS_IN_ROW) {
        return failed(`Поиск остановлен на строке ${row.pos}: шлюз ${MAX_FAILS_IN_ROW} раз подряд ответил ошибкой — ${res.error}`);
      }
    }

    const folded = aggregateLeakTuples(leaks, cols);
    // Фильтр строк результата: возраст считается на момент записи строки.
    const now = new Date();
    const found = folded.filter((cells) => listRowPasses(cells, req.checks, cols, now));
    v.rejected += folded.length - found.length;
    if (found.length) {
      const fit = found.slice(0, Math.max(0, LIST_MAX_ROWS - this.targetRows));
      if (fit.length) {
        const added: ListRow[] = fit.map((cells, n) => ({ id: resultRowId(task, row.pos, n), cells }));
        await deps.lists.addRows(req.targetId, added);
        this.targetRows += added.length;
        v.written += added.length;
      }
      v.found++;
      if (fit.length < found.length) {
        v.done++;
        v.lastRow = row.pos;
        return failed(`В списке результатов достигнут предел в ${LIST_MAX_ROWS} строк — поиск остановлен на строке ${row.pos}`);
      }
    }
    // Всё найденное по строке записано (отсеянное фильтром в список и не должно попасть) — строка обработана.
    if (complete && req.markColumnId) {
      await deps.lists.setCells(req.sourceId, [{ rowId: row.id, columnId: req.markColumnId, value: '1' }]);
      v.marked++;
    }
    v.done++;
    v.lastRow = row.pos;
    if (v.done % 100 === 0) console.log(`list-search ${task.id}: строк ${v.done} из ${v.total} (последняя — ${row.pos}), записано ${v.written}`);
    return null;
  }
}

/**
 * Вид задания list-search: шаги исполняет сайт (исполнитель tasks/runner.ts через stepTaskHandler) или воркер
 * (tasks/remote.ts). Воркерам шаги отдаются только при настоящем шлюзе: с имитацией ([api] enabled = false) идти некуда.
 */
export function listSearchSteps(deps: Deps): StepHandler {
  return {
    kind: LIST_SEARCH_KIND,
    capability: CAPABILITY,
    remote: appConfig.api.enabled,
    async open(task) {
      const { req } = task.params as Params;
      const v = progressOf(task);
      const failed = (error: string): StepFailed => ({ state: 'failed', error, progress: v });
      // Задание могло пролежать в очереди или пережить перезапуск: токен и права на списки берутся заново.
      const owner = await deps.users.get(task.ownerId);
      const token = owner ? await deps.bot.getApiToken(owner.tgId) : null;
      if (!token) return failed('У аккаунта нет токена API — поиск списком остановлен');
      const [source, target] = await Promise.all([deps.lists.head(req.sourceId), deps.lists.head(req.targetId)]);
      if (!source || !can(task.ownerId, req.markColumnId ? 'edit' : 'read', source)) return failed('Исходный список больше недоступен — поиск списком остановлен');
      if (!target || !can(task.ownerId, 'edit', target)) return failed('Список результатов больше недоступен для правки — поиск списком остановлен');
      const rows = (await deps.tasks.plan(task.id)) as PlannedListRow[] | null;
      if (!Array.isArray(rows)) return failed('План поиска списком не найден — запустите поиск заново');
      if (v.done) console.log(`list-search ${task.id}: продолжение со строки плана ${v.done + 1} из ${rows.length}`);
      return new ListSearchRun(deps, task, token, rows, v, target.rowCount);
    },
    async exec(run, unit, signal) {
      const r = run as ListSearchRun;
      return execGatewayWork(deps, r.context.token, unit.work as GatewayWork, signal);
    },
    notification: (_task, end, lang) => listSearchNotification(lang, end.state, end.progress as Progress, config.siteUrl),
  };
}

/**
 * Проверяет запрос теми же правилами, что и страница, и ставит задание в очередь. Права: исходный список — чтение
 * (правка, если в нём отмечаются обработанные строки), список результатов — правка. clear — строки списка результатов
 * удаляются до постановки задания.
 */
export async function startListSearch(deps: Deps, user: { id: string; tgId: string }, req: ListSearchRequest): Promise<ListSearchJobView> {
  const busy = () => new ListSearchRefused('LIST_SEARCH_BUSY');
  // Быстрый отказ до чтения списков; от двух одновременных запусков защищает сама очередь (TaskBusy).
  const last = await deps.tasks.latest(user.id, LIST_SEARCH_KIND);
  if (last && (last.state === 'queued' || last.state === 'running')) throw busy();

  const bad = (why: string) => new ListSearchRefused(`LIST_SEARCH_BAD: ${why}`);
  if (req.sourceId === req.targetId) throw bad('исходный список и список результатов совпадают');
  const [source, target] = await Promise.all([deps.lists.get(req.sourceId), deps.lists.get(req.targetId)]);
  if (!source || !can(user.id, 'read', source)) throw bad('исходный список недоступен');
  if (!target || !can(user.id, 'edit', target)) throw bad('список результатов недоступен для правки');

  const variants = chosenListVariants(source.columns, req.variants);
  if (!variants.length) throw bad('не выбран вариант поиска');
  if (req.filter.cond && !listConditionValid(source.columns, req.filter.cond.columnId)) throw bad('колонки условия допуска нет в исходном списке');
  if (req.markColumnId) {
    if (!listMarkColumns(source.columns).some((c) => c.id === req.markColumnId)) throw bad('колонки-флага для отметки обработанных строк нет в исходном списке');
    if (!can(user.id, 'edit', source)) throw bad('исходный список недоступен для правки — поставить флаг в нём нельзя');
  }
  const cols = listResultColumns(target.columns, new Set(req.columns), req.mapping);
  if (!cols.length) throw bad('в списке результатов нет колонок, которые заполняет поиск');
  const checksProblem = listChecksProblem(req.checks, cols);
  if (checksProblem === 'age') throw bad('для условия по возрасту в списке результатов нужна колонка даты рождения');
  if (checksProblem === 'column') throw bad('условие фильтра ссылается на колонку, которую поиск не заполняет');
  if (target.rows.length && !req.targetMode) throw bad('список результатов не пуст');

  // Строки без значения для отмеченных вариантов и не прошедшие условие в поиск не идут.
  const { rows, skipped } = planListRows(source.rows, req.filter, variants);
  if (!rows.length) throw new ListSearchRefused('LIST_SEARCH_NO_ROWS');

  const token = await deps.bot.getApiToken(user.tgId);
  if (!token) throw new ListSearchRefused('NO_API_TOKEN');

  if (target.rows.length && req.targetMode === 'clear') await deps.lists.removeRows(target.id, target.rows.map((r) => r.id));

  const params: Params = { req, sourceTitle: source.title, targetTitle: target.title, cols };
  const progress: Progress = { ...ZERO, total: rows.length, skipped };
  // На связи воркер владельца (или общий) — сайт даёт ему фору; не взял никто — исполнит сам.
  const headStart = appConfig.workers.enabled && appConfig.api.enabled && (await deps.workers.online(user.id, CAPABILITY, WORKER_ONLINE_MS));
  const task = await deps.tasks.create({ id: newId(), kind: LIST_SEARCH_KIND, ownerId: user.id, params, plan: rows, progress, siteDelayMs: headStart ? WORKER_HEAD_START_MS : 0 }).catch((e: unknown) => {
    throw e instanceof TaskBusy ? busy() : e;
  });
  console.log(`list-search ${task.id}: в очереди — строк ${rows.length} (пропущено отбором ${skipped}), вариантов ${variants.length}, колонок ${cols.length}${headStart ? '; фора воркеру' : ''}`);
  wakeTasks();
  if (headStart) setTimeout(wakeTasks, WORKER_HEAD_START_MS + 500).unref();
  return view(task);
}

/** Последнее задание пользователя (в очереди, идущее или завершённое); null — нет или итог убран. */
export async function currentListSearch(deps: Deps, userId: string): Promise<ListSearchJobView | null> {
  const task = await deps.tasks.latest(userId, LIST_SEARCH_KIND);
  return task ? view(task, await workerName(deps, task)) : null;
}

/** Отмена: задание из очереди снимается сразу, идущее останавливается после текущего поиска; записанные строки остаются. */
export async function cancelListSearch(deps: Deps, userId: string, id: string): Promise<boolean> {
  const r = await deps.tasks.cancel(id, userId);
  if (r === 'requested') abortTask(id);
  return r !== null;
}

/** Убирает завершённое задание (итог больше не показывается). */
export function dismissListSearch(deps: Deps, userId: string, id: string): Promise<boolean> {
  return deps.tasks.dismiss(id, userId);
}
