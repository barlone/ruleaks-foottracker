import { createHash } from 'node:crypto';
import {
  LIST_MAX_ROWS, aggregateLeakTuples, chosenListVariants, findKind, listChecksProblem, listConditionValid, listMarkColumns, listResultColumns, listRowPasses,
  newId,
  planListRows, rawSearchPath, searchParams,
  type Lang, type LeakCard, type ListResultColumn, type ListRow, type ListRowQuery, type ListSearchJobView, type ListSearchRequest, type PlannedListRow,
} from '@ft/shared';
import { alert, errorLine } from '../alerting.ts';
import { can } from '../authz.ts';
import { appConfig, config } from '../config.ts';
import { listSearchNotification } from '../notify/task.ts';
import { TaskBusy, type Deps, type Task } from '../ports.ts';
import { abortTask, wakeTasks, type TaskControl, type TaskHandler, type TaskOutcome } from '../tasks/runner.ts';
import { waitDone } from './wait.ts';

// «Поиск списком»: для каждой отобранной строки исходного списка — поиски по выбранным вариантам (простой поиск
// шлюза, без снимков в истории), записи всех утечек сворачиваются в строки (aggregateLeakTuples в @ft/shared) и
// сразу дописываются в список результатов — остановленный поиск ничего из найденного не теряет.
// Это длительное задание (шлюз пропускает запрос в секунду, список в десятки тысяч строк — это часы): оно лежит в
// очереди заданий (TaskRepo, вид list-search) и идёт под исполнителем tasks/runner.ts. Перезапуск сервера его не
// обрывает: ход записывается после каждой строки исходного списка, задание продолжается со следующей.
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
/** Пауза после ошибки шлюза: перегрузка обычно проходит за секунды. */
const FAIL_PAUSE_MS = 5_000;
/** Код шлюза «неверные параметры»: значение строки не годится для поиска — это не сбой шлюза. */
const BAD_PARAMS = 2;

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

function view(task: Task): ListSearchJobView {
  const p = task.params as Params;
  return {
    id: task.id, state: task.state,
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

/** Один поиск по значению строки: записи утечек или ошибка шлюза (code — его код, если он отказал по делу). */
async function search(deps: Deps, token: string, q: ListRowQuery): Promise<{ leaks: LeakCard[] } | { error: string; code?: number }> {
  const kind = findKind(q.kind);
  if (!kind) return { error: `неизвестный вид поиска ${q.kind}`, code: BAD_PARAMS };
  try {
    const first = await deps.gateway.start(token, rawSearchPath(kind, q.value), searchParams(kind, q.value));
    if (first.state === 'failed') return { error: first.error, code: first.code };
    const body = (await waitDone(deps.gateway, token, 'ruleaks', first, appConfig.api.jobTimeoutMs)) as { job?: { leaks?: LeakCard[] } } | null;
    return { leaks: body?.job?.leaks ?? [] };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Задание под исполнителем: с записанного хода до конца плана, отмены или остановки сервера. */
async function run(deps: Deps, task: Task, ctl: TaskControl): Promise<TaskOutcome> {
  const { req, cols } = task.params as Params;
  const v = progressOf(task);
  const failed = (error: string): TaskOutcome => ({ state: 'failed', error, progress: v });

  // Задание могло пролежать в очереди или пережить перезапуск: токен и права на списки берутся заново.
  const owner = await deps.users.get(task.ownerId);
  const token = owner ? await deps.bot.getApiToken(owner.tgId) : null;
  if (!token) return failed('У аккаунта нет токена API — поиск списком остановлен');
  const [source, target] = await Promise.all([deps.lists.head(req.sourceId), deps.lists.head(req.targetId)]);
  if (!source || !can(task.ownerId, req.markColumnId ? 'edit' : 'read', source)) return failed('Исходный список больше недоступен — поиск списком остановлен');
  if (!target || !can(task.ownerId, 'edit', target)) return failed('Список результатов больше недоступен для правки — поиск списком остановлен');
  const rows = (await deps.tasks.plan(task.id)) as PlannedListRow[] | null;
  if (!Array.isArray(rows)) return failed('План поиска списком не найден — запустите поиск заново');

  /** Сколько строк сейчас в списке результатов (предел — LIST_MAX_ROWS). */
  let targetRows = target.rowCount;
  let fails = 0;
  if (v.done) console.log(`list-search ${task.id}: продолжение со строки плана ${v.done + 1} из ${rows.length}`);
  for (let i = v.done; i < rows.length; i++) {
    const row = rows[i]!;
    if (ctl.signal.aborted) return { state: 'stopped', progress: v };
    const leaks: LeakCard[] = [];
    // Все ли поиски строки дали ответ: после сбоя шлюза найденное по строке неполно, и «обработано» ей не ставится.
    // Отказ «неверные параметры» сбоем не считается — повтор ничего не изменит.
    let complete = true;
    for (const q of row.queries) {
      const res = await search(deps, token, q);
      if (ctl.signal.aborted) return { state: 'stopped', progress: v };
      if ('leaks' in res) {
        leaks.push(...res.leaks);
        fails = 0;
        continue;
      }
      v.errors++;
      if (res.code === BAD_PARAMS) continue;
      complete = false;
      if (++fails >= MAX_FAILS_IN_ROW) {
        return failed(`Поиск остановлен на строке ${row.pos}: шлюз ${MAX_FAILS_IN_ROW} раз подряд ответил ошибкой — ${res.error}`);
      }
      await sleep(FAIL_PAUSE_MS);
    }

    const folded = aggregateLeakTuples(leaks, cols);
    // Фильтр строк результата: возраст считается на момент записи строки.
    const now = new Date();
    const found = folded.filter((cells) => listRowPasses(cells, req.checks, cols, now));
    v.rejected += folded.length - found.length;
    if (found.length) {
      const fit = found.slice(0, Math.max(0, LIST_MAX_ROWS - targetRows));
      if (fit.length) {
        const added: ListRow[] = fit.map((cells, n) => ({ id: resultRowId(task, row.pos, n), cells }));
        await deps.lists.addRows(req.targetId, added);
        targetRows += added.length;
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
    // Точка продолжения: после перезапуска сервера поиск пойдёт со следующей строки плана.
    await ctl.save({ ...v });
    if (v.done % 100 === 0) console.log(`list-search ${task.id}: строк ${v.done} из ${v.total} (последняя — ${row.pos}), записано ${v.written}`);
  }
  return { state: 'done', progress: v };
}

/** Обработчик вида list-search для исполнителя заданий (tasks/runner.ts). */
export function listSearchHandler(deps: Deps): TaskHandler {
  return {
    kind: LIST_SEARCH_KIND,
    async run(task, ctl) {
      /** Последний записанный ход: счётчики недоделанной строки в итог упавшего задания не идут. */
      let saved = progressOf(task);
      const save = async (p: unknown) => {
        await ctl.save(p);
        saved = p as Progress;
      };
      let out: TaskOutcome;
      try {
        out = await run(deps, task, { signal: ctl.signal, save });
      } catch (e) {
        console.error(`list-search ${task.id}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        alert('search:list', `Поиск списком прервался: ${errorLine(e)}`);
        out = { state: 'failed', error: 'Поиск списком прервался из-за ошибки на сервере', progress: saved };
      }
      const v = out.progress as Progress;
      const error = out.state === 'failed' && out.error ? ` — ${out.error}` : '';
      console.log(`list-search ${task.id}: ${out.state} — строк ${v.done} из ${v.total}, найдено по ${v.found}, записано ${v.written}, отсеяно фильтром ${v.rejected}, отмечено флагом ${v.marked}, ошибок ${v.errors}${error}`);
      return out;
    },
    notification: (_task, end, lang: Lang) => listSearchNotification(lang, end.state, end.progress as Progress, config.siteUrl),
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
  const task = await deps.tasks.create({ id: newId(), kind: LIST_SEARCH_KIND, ownerId: user.id, params, plan: rows, progress }).catch((e: unknown) => {
    throw e instanceof TaskBusy ? busy() : e;
  });
  console.log(`list-search ${task.id}: в очереди — строк ${rows.length} (пропущено отбором ${skipped}), вариантов ${variants.length}, колонок ${cols.length}`);
  wakeTasks();
  return view(task);
}

/** Последнее задание пользователя (в очереди, идущее или завершённое); null — нет или итог убран. */
export async function currentListSearch(deps: Deps, userId: string): Promise<ListSearchJobView | null> {
  const task = await deps.tasks.latest(userId, LIST_SEARCH_KIND);
  return task ? view(task) : null;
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
