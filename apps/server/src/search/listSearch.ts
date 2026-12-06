import { randomBytes } from 'node:crypto';
import {
  LIST_MAX_ROWS, aggregateLeakTuples, chosenListVariants, findKind, listChecksProblem, listConditionValid, listResultColumns, listRowPasses, newId,
  planListRows, rawSearchPath, searchParams,
  type LeakCard, type ListResultColumn, type ListRow, type ListRowCheck, type ListRowQuery, type ListSearchJobView, type ListSearchRequest, type PlannedListRow,
} from '@ft/shared';
import { alert, errorLine } from '../alerting.ts';
import { can } from '../authz.ts';
import { appConfig } from '../config.ts';
import type { Deps } from '../ports.ts';
import { waitDone } from './wait.ts';

// «Поиск списком»: для каждой отобранной строки исходного списка — поиски по выбранным вариантам (простой поиск
// шлюза, без снимков в истории), записи всех утечек сворачиваются в строки (aggregateLeakTuples в @ft/shared) и
// сразу дописываются в список результатов — остановленный поиск ничего из найденного не теряет.
// Задание идёт на сервере само (шлюз пропускает запрос в секунду, список в десятки тысяч строк — это часы) и живёт
// в памяти: перезапуск сервера его обрывает, записанные строки остаются; продолжить можно с lastRow + 1 (отбор
// строк на странице). У пользователя — одно задание одновременно, во всём процессе — не больше MAX_RUNNING.

/** Отказ запустить: код для страницы (lib/errors.ts). */
export class ListSearchRefused extends Error {}

/** Сколько заданий одновременно во всём процессе: каждое — непрерывный поток запросов к шлюзу. */
const MAX_RUNNING = 3;
/** Столько ошибок шлюза подряд — он недоступен или токен не принят: задание останавливается. */
const MAX_FAILS_IN_ROW = 5;
/** Пауза после ошибки шлюза: перегрузка обычно проходит за секунды. */
const FAIL_PAUSE_MS = 5_000;
/** Завершённое задание помнится столько (итог виден при возврате на страницу). */
const TTL_MS = 24 * 60 * 60_000;
/** Код шлюза «неверные параметры»: значение строки не годится для поиска — это не сбой шлюза. */
const BAD_PARAMS = 2;

interface Job {
  id: string;
  userId: string;
  view: ListSearchJobView;
  rows: PlannedListRow[];
  cols: ListResultColumn[];
  /** Фильтр строк результата: в список пишутся только прошедшие все условия. */
  checks: ListRowCheck[];
  /** Сколько строк сейчас в списке результатов (предел — LIST_MAX_ROWS). */
  targetRows: number;
  ctrl: AbortController;
  touched: number;
}

const jobs = new Map<string, Job>();

function sweep() {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.view.state !== 'running' && now - j.touched > TTL_MS) jobs.delete(id);
}

setInterval(sweep, 10 * 60_000).unref();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function finish(job: Job, state: Exclude<ListSearchJobView['state'], 'running'>, error: string | null = null) {
  if (job.view.state !== 'running') return;
  job.view.state = state;
  job.view.error = error;
  job.view.finishedAt = new Date().toISOString();
  job.touched = Date.now();
  const v = job.view;
  console.log(`list-search ${job.id}: ${state} — строк ${v.done} из ${v.total}, найдено по ${v.found}, записано ${v.written}, отсеяно фильтром ${v.rejected}, ошибок ${v.errors}${error ? ` — ${error}` : ''}`);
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

async function run(deps: Deps, job: Job, token: string) {
  const v = job.view;
  let fails = 0;
  for (const row of job.rows) {
    if (job.ctrl.signal.aborted) return finish(job, 'cancelled');
    const leaks: LeakCard[] = [];
    for (const q of row.queries) {
      const res = await search(deps, token, q);
      if (job.ctrl.signal.aborted) return finish(job, 'cancelled');
      if ('leaks' in res) {
        leaks.push(...res.leaks);
        fails = 0;
        continue;
      }
      v.errors++;
      if (res.code === BAD_PARAMS) continue;
      if (++fails >= MAX_FAILS_IN_ROW) {
        return finish(job, 'failed', `Поиск остановлен на строке ${row.pos}: шлюз ${MAX_FAILS_IN_ROW} раз подряд ответил ошибкой — ${res.error}`);
      }
      await sleep(FAIL_PAUSE_MS);
    }

    const folded = aggregateLeakTuples(leaks, job.cols);
    // Фильтр строк результата: возраст считается на момент записи строки.
    const now = new Date();
    const found = folded.filter((cells) => listRowPasses(cells, job.checks, job.cols, now));
    v.rejected += folded.length - found.length;
    if (found.length) {
      const fit = found.slice(0, Math.max(0, LIST_MAX_ROWS - job.targetRows));
      if (fit.length) {
        const rows: ListRow[] = fit.map((cells) => ({ id: newId(), cells }));
        await deps.lists.addRows(v.targetId, rows);
        job.targetRows += rows.length;
        v.written += rows.length;
      }
      v.found++;
      if (fit.length < found.length) {
        v.done++;
        v.lastRow = row.pos;
        return finish(job, 'failed', `В списке результатов достигнут предел в ${LIST_MAX_ROWS} строк — поиск остановлен на строке ${row.pos}`);
      }
    }
    v.done++;
    v.lastRow = row.pos;
    job.touched = Date.now();
    if (v.done % 100 === 0) console.log(`list-search ${job.id}: строк ${v.done} из ${v.total} (последняя — ${row.pos}), записано ${v.written}`);
  }
  finish(job, 'done');
}

/**
 * Проверяет запрос теми же правилами, что и страница, и запускает задание. Права: исходный список — чтение,
 * список результатов — правка. clear — строки списка результатов удаляются до начала поиска.
 */
export async function startListSearch(deps: Deps, user: { id: string; tgId: string }, req: ListSearchRequest): Promise<ListSearchJobView> {
  sweep();
  const mine = [...jobs.values()].filter((j) => j.userId === user.id);
  if (mine.some((j) => j.view.state === 'running')) throw new ListSearchRefused('LIST_SEARCH_BUSY');
  if ([...jobs.values()].filter((j) => j.view.state === 'running').length >= MAX_RUNNING) throw new ListSearchRefused('LIST_SEARCH_LIMIT');

  const bad = (why: string) => new ListSearchRefused(`LIST_SEARCH_BAD: ${why}`);
  if (req.sourceId === req.targetId) throw bad('исходный список и список результатов совпадают');
  const [source, target] = await Promise.all([deps.lists.get(req.sourceId), deps.lists.get(req.targetId)]);
  if (!source || !can(user.id, 'read', source)) throw bad('исходный список недоступен');
  if (!target || !can(user.id, 'edit', target)) throw bad('список результатов недоступен для правки');

  const variants = chosenListVariants(source.columns, req.variants);
  if (!variants.length) throw bad('не выбран вариант поиска');
  if (req.filter.cond && !listConditionValid(source.columns, req.filter.cond.columnId)) throw bad('колонки условия допуска нет в исходном списке');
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

  // Лишние завершённые задания пользователя — долой: помнится только последнее.
  for (const j of mine) jobs.delete(j.id);
  const job: Job = {
    id: randomBytes(12).toString('base64url'),
    userId: user.id,
    view: {
      id: '', state: 'running',
      sourceId: source.id, sourceTitle: source.title, targetId: target.id, targetTitle: target.title,
      total: rows.length, done: 0, lastRow: null, found: 0, written: 0, skipped, rejected: 0, errors: 0, error: null,
      startedAt: new Date().toISOString(), finishedAt: null,
    },
    rows,
    cols,
    checks: req.checks,
    targetRows: req.targetMode === 'clear' ? 0 : target.rows.length,
    ctrl: new AbortController(),
    touched: Date.now(),
  };
  job.view.id = job.id;
  jobs.set(job.id, job);
  console.log(`list-search ${job.id}: старт — строк ${rows.length} (пропущено отбором ${skipped}), вариантов ${variants.length}, колонок ${cols.length}`);
  void run(deps, job, token).catch((e: Error) => {
    console.error(`list-search ${job.id}: ${e.stack ?? e.message}`);
    alert('search:list', `Поиск списком прервался: ${errorLine(e)}`);
    finish(job, 'failed', 'Поиск списком прервался из-за ошибки на сервере');
  });
  return { ...job.view };
}

/** Последнее задание пользователя (идущее или завершённое); null — нет. */
export function currentListSearch(userId: string): ListSearchJobView | null {
  let last: Job | null = null;
  for (const j of jobs.values()) if (j.userId === userId && (!last || j.view.startedAt > last.view.startedAt)) last = j;
  if (!last) return null;
  if (last.view.state !== 'running') last.touched = Date.now();
  return { ...last.view };
}

/** Останавливает задание после текущего поиска; уже записанные строки остаются. */
export function cancelListSearch(userId: string, id: string): boolean {
  const j = jobs.get(id);
  if (!j || j.userId !== userId || j.view.state !== 'running') return false;
  j.ctrl.abort();
  return true;
}

/** Убирает завершённое задание (итог больше не показывается). */
export function dismissListSearch(userId: string, id: string): boolean {
  const j = jobs.get(id);
  if (!j || j.userId !== userId || j.view.state === 'running') return false;
  return jobs.delete(id);
}
