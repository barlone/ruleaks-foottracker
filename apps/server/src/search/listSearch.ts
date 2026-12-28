import { createHash } from 'node:crypto';
import {
  LIST_MAX_ROWS, LIST_TEXTLIST, aggregateLeakTuples, bestLeakRow, fillListCells, chosenListVariants, findKind, listCheckColumns, listChecksProblem, listCopiesProblem, listConditionValid, listMarkColumns, listPersonCells, listQueryPerson, listResultColumns, listRowPasses,
  isNameVariant, isPhoneVariant, newId, singlePerson,
  planListRows, rawSearchPath, searchParams,
  type LeakCard, type ListAmbiguity, type ListColumn, type ListResultColumn, type ListRow, type ListSearchJobView, type ListSearchRequest, type PlannedListRow,
} from '@ft/shared';
import { can } from '../authz.ts';
import { appConfig, config } from '../config.ts';
import { listSearchNotification } from '../notify/task.ts';
import { TaskBusy, TaskLost, type DataListHead, type Deps, type GatewayStats, type Task } from '../ports.ts';
import {
  GATEWAY_BAD_PARAMS, GATEWAY_TOO_BIG, GatewayResult, execGatewayWork, gatewayContext,
  type GatewayCall, type GatewayContext, type GatewayWork,
} from '../tasks/gatewayWork.ts';
import { diagLog, diagOn } from '../diag.ts';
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
//   plan     — снимок отобранных строк исходного списка с их поисками и переносимыми ячейками: правки списка на идущий поиск не влияют;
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
  /** Колонки списка результатов, которые берутся из исходного списка (req.copies), — тоже как при запуске; у старых заданий нет. */
  copied?: Pick<ListColumn, 'id' | 'type'>[];
}

/** tasks.progress задания: счётчики страницы. */
type Progress = Pick<ListSearchJobView, 'total' | 'done' | 'lastRow' | 'found' | 'written' | 'skipped' | 'rejected' | 'marked' | 'ambiguous' | 'bare' | 'errors' | 'truncated'>;

const ZERO: Progress = { total: 0, done: 0, lastRow: null, found: 0, written: 0, skipped: 0, rejected: 0, marked: 0, ambiguous: 0, bare: 0, errors: 0, truncated: 0 };

const progressOf = (task: Task): Progress => ({ ...ZERO, ...(task.progress as Partial<Progress> | null) });

/** Имя воркера, который исполняет задание; null — его исполняет сервер сайта (или никто). */
export async function workerName(deps: Deps, task: Task): Promise<string | null> {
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

/** Как часто в журнал идёт отчёт о затратах времени. */
const REPORT_MS = 60_000;

/** Затраты времени с прошлого отчёта (мс) и счётчики работы. */
const zeroSpent = () => ({
  /** Запросы к шлюзу целиком (шаг на сервере сайта): ожидание интервала, сами запросы, опрос задач. */
  exec: 0,
  /** Проверка и разбор ответов шлюза. */
  parse: 0,
  /** Свёртка записей утечек в строки. */
  fold: 0,
  /** Фильтр строк результата. */
  filter: 0,
  /** Запись строк в список результатов. */
  write: 0,
  /** Отметка обработанных строк в исходном списке. */
  mark: 0,
  /** Запись хода задания (между концом одного шага и началом следующего). */
  save: 0,
  rows: 0, searches: 0, tuples: 0, folded: 0, written: 0, writes: 0, marks: 0,
});

const sec = (ms: number) => (ms / 1000).toFixed(1);

/** Запрос к шлюзу по одному поиску строки; null — вид поиска сайту неизвестен. */
function callOf(q: PlannedListRow['queries'][number]): GatewayCall | null {
  const kind = findKind(q.kind);
  return kind ? { path: rawSearchPath(kind, q.value), params: searchParams(kind, q.value), poll: '/ruleaks/v1/job.results' } : null;
}

/** Список результатов — сам исходный список: найденное дописывается в его строки. */
const inPlace = (req: Pick<ListSearchRequest, 'sourceId' | 'targetId'>): boolean => req.sourceId === req.targetId;

/** Условия фильтра при записи в исходный список применимы ко всем его колонкам: строка в нём уже есть целиком. */
const inPlaceCheckColumns = (cols: readonly ListResultColumn[], columns: readonly ListColumn[]) =>
  listCheckColumns(cols, columns.filter((c) => !cols.some((x) => x.id === c.id)));

/** Время с прошлой отметки — в счётчик этапа. */
type Lap = (stage: 'parse' | 'fold' | 'filter' | 'write' | 'mark') => void;

/** Сколько id строк результата прошлой попытки убирается перед повтором строки (см. applyStep). */
const RETRY_SWEEP_ROWS = 5000;

const NO_RIGHTS = 'Доступ изменился — поиск списком остановлен';

/** Токен, права на списки и их колонки сейчас; строка — почему продолжать нельзя. */
async function current(deps: Deps, userId: string, p: Params, token: string): Promise<{ target: DataListHead } | string> {
  const { req } = p;
  const user = await deps.users.get(userId);
  if (!user || !(await deps.bot.getAccess(user.tgId)).active || await deps.bot.getApiToken(user.tgId) !== token) return NO_RIGHTS;
  const source = await deps.lists.head(req.sourceId);
  if (!source || !can(userId, req.markColumnId ? 'edit' : 'read', source)) return NO_RIGHTS;
  const target = await deps.lists.head(req.targetId);
  if (!target || !can(userId, 'edit', target)) return NO_RIGHTS;
  return columnsChanged(p, source, target) ?? { target };
}

/**
 * Колонки, с которыми поиск запущен, ещё на месте? Удалённую или сменившую тип хранилище молча пропустило бы: строки
 * легли бы без части найденного, а счётчики росли бы, как будто всё записано.
 */
function columnsChanged({ req, cols, copied = [] }: Params, source: DataListHead, target: DataListHead): string | null {
  const lost = cols.some((c) => {
    const type = target.columns.find((x) => x.id === c.id)?.type;
    return c.multi ? type !== LIST_TEXTLIST : type !== c.field;
  }) || copied.some((c) => target.columns.find((x) => x.id === c.id)?.type !== c.type);
  if (lost) return 'В списке результатов удалили или изменили колонку, в которую пишет поиск, — поиск списком остановлен';
  if ([...cols, ...copied].some((c) => target.columns.find((x) => x.id === c.id)?.locked)) {
    return 'Колонку списка результатов, в которую пишет поиск, сделали неизменяемой — поиск списком остановлен';
  }
  if (req.markColumnId && !listMarkColumns(source.columns).some((c) => c.id === req.markColumnId)) {
    return 'В исходном списке удалили или изменили колонку отметки (или сделали её неизменяемой) — поиск списком остановлен';
  }
  return null;
}

/** Идущее задание: строки плана, ход и запись найденного. Шаг seq — строка плана с этим номером. */
class ListSearchRun implements StepRun {
  readonly context: GatewayContext;
  /** Сбоев шлюза подряд (по всем строкам). */
  fails = 0;
  private spent = zeroSpent();
  private reportedAt = Date.now();
  /** Пишется ли отчёт о затратах времени: диагностика у владельца задания (diag.ts), перечитывается на каждом шаге. */
  private diag = false;
  /** Счётчики клиента шлюза на момент прошлого отчёта. */
  private gatewayWas: GatewayStats | null = null;
  /** Когда закончился прошлый шаг: до начала следующего идёт запись хода. */
  private stepEndedAt = 0;

  constructor(
    private deps: Deps, private task: Task, token: string, private rows: PlannedListRow[],
    private v: Progress,
  ) {
    this.context = gatewayContext(token);
  }

  progress(): Progress {
    return { ...this.v };
  }

  /** Первый шаг после захвата задания ещё не записан: его строка могла быть найдена и записана до сбоя. */
  private firstStep = true;

  /**
   * Перед записью первой после захвата строки убираются строки её прошлой попытки: id строки результата зависит от
   * её номера после свёртки, и если шлюз на повторе ответил иначе, вставка по занятым id оставила бы старые (возможно,
   * неполные) строки вместо новых.
   */
  private async sweepRetry(deps: Deps, target: DataListHead, pos: number): Promise<DataListHead> {
    if (!this.firstStep) return target;
    this.firstStep = false;
    await deps.lists.removeRows(target.id, Array.from({ length: RETRY_SWEEP_ROWS }, (_, n) => resultRowId(this.task, pos, n)));
    return (await deps.lists.head(target.id)) ?? target;
  }

  next(): StepUnit | null {
    const row = this.rows[this.v.done];
    if (!row) return null;
    const calls = row.queries.map(callOf);
    return { seq: this.v.done, total: this.rows.length, work: { calls, maxFails: MAX_FAILS_IN_ROW - this.fails } satisfies GatewayWork };
  }

  /** Шаг начинается на сервере сайта: время с конца прошлого шага — запись хода. */
  execStarts() {
    if (this.stepEndedAt) this.spent.save += Date.now() - this.stepEndedAt;
    this.stepEndedAt = 0;
  }

  /** Запросы шага к шлюзу, выполненные сервером сайта, заняли ms. */
  execTook(ms: number) {
    this.spent.exec += ms;
  }

  /**
   * Отчёт в журнал (только при включённой диагностике владельца) о том, на что ушло время с прошлого отчёта: раз в
   * REPORT_MS и в конце задания. По нему видно,
   * что держит поиск — интервал шлюза, сами запросы, свёртка или запись в базу. Счётчики шлюза — по токену
   * владельца: его поиски со страниц сайта за это время тоже в них.
   */
  private report(final: boolean) {
    const now = Date.now();
    const wall = now - this.reportedAt;
    if (!this.spent.rows || (!final && wall < REPORT_MS)) return;
    const t = this.spent;
    const g = this.deps.gateway.stats?.(this.context.token) ?? null;
    const was = this.gatewayWas;
    // Очередь токена могли убрать и завести заново (счётчики с нуля) — тогда разница считается от нуля.
    const d = (k: keyof GatewayStats) => (g ? g[k] - (was && was[k] <= g[k] ? was[k] : 0) : 0);
    const other = wall - (t.exec + t.parse + t.fold + t.filter + t.write + t.mark + t.save);
    const parts = [
      `list-search ${this.task.id}: за ${sec(wall)} с строк ${t.rows} (${(wall / 1000 / t.rows).toFixed(2)} с/строку), поисков ${t.searches}, записей утечек ${t.tuples} → строк ${t.folded}, записано ${t.written}`,
      t.exec
        ? `шлюз ${sec(t.exec)} с (${Math.round((100 * t.exec) / wall)} %)` + (g
          ? `: ожидание интервала ${sec(d('waitMs'))}, запросы ${sec(d('httpMs'))}, паузы после отказов ${sec(d('pauseMs'))}, опрос задач ${sec(d('pollMs'))}, ожидание между опросами ${sec(Math.max(0, t.exec - d('waitMs') - d('httpMs') - d('pauseMs') - d('pollMs')))}`
            + `; запросов ${d('requests')}, с кодом последовательности ${d('chained')}, отказов ${d('refused')}, опросов ${d('polls')}`
          : '')
        : 'шлюз — у воркера',
      `разбор ответов ${sec(t.parse)}`,
      `свёртка ${sec(t.fold)}`,
      `фильтр ${sec(t.filter)}`,
      `запись результатов ${sec(t.write)} (${t.writes} раз)`,
      `отметка строк ${sec(t.mark)} (${t.marks})`,
      `запись хода ${sec(t.save)}`,
      `${t.exec ? 'прочее' : 'ожидание воркера и запись хода'} ${sec(Math.max(0, other))}`,
    ];
    // Отчёт — подробная диагностика: только если администратор включил её владельцу задания.
    if (this.diag) diagLog(this.task.ownerId, parts.join(' | '));
    this.spent = zeroSpent();
    this.reportedAt = now;
    this.gatewayWas = g;
  }

  async authorize(): Promise<StepFailed | null> {
    const now = await current(this.deps, this.task.ownerId, this.task.params as Params, this.context.token);
    return typeof now === 'string' ? { state: 'failed', error: now, progress: this.progress() } : null;
  }

  async apply(seq: number, result: unknown): Promise<StepEnd | null> {
    const { req } = this.task.params as Params;
    const end = await this.deps.atomic({ kind: 'lists', ids: [req.sourceId, req.targetId], userId: this.task.ownerId }, async (tx) => {
      // Задание могли перехватить или закончить, пока исполнитель молчал: писать в списки он уже не вправе.
      if (!this.task.runner || !(await tx.tasks.hold(this.task.id, this.task.runner))) throw new TaskLost();
      const now = await current(tx, this.task.ownerId, this.task.params as Params, this.context.token);
      if (typeof now === 'string') return { state: 'failed', error: now, progress: this.progress() } satisfies StepFailed;
      return this.applyStep(tx, now.target, seq, result);
    });
    this.diag = await diagOn(this.deps, this.task.ownerId);
    this.report(end !== null || this.v.done >= this.rows.length);
    this.stepEndedAt = Date.now();
    return end;
  }

  /** target — список результатов, прочитанный в этой же транзакции: колонки проверены, число строк — нынешнее. */
  private async applyStep(deps: Deps, target: DataListHead, seq: number, result: unknown): Promise<StepEnd | null> {
    const { task, v } = this;
    const t = this.spent;
    let at = Date.now();
    /** Время с прошлой отметки — в счётчик этапа. */
    const lap: Lap = (k) => {
      const now = Date.now();
      t[k] += now - at;
      at = now;
    };
    t.rows++;
    const { req, cols, copied = [] } = task.params as Params;
    const row = this.rows[seq];
    if (seq !== v.done || !row) throw new Error(`результат шага ${seq}, а ожидается ${v.done}`);
    const { outcomes } = GatewayResult.parse(result);
    const failed = (error: string): StepFailed => ({ state: 'failed', error, progress: this.progress() });

    const leaks: LeakCard[] = [];
    /** Ответы поисков по ФИО, в каждом из которых один человек (правило единственного варианта): каждый — одной строкой. */
    const persons: LeakCard[][] = [];
    // Все ли поиски строки дали полный ответ: после сбоя шлюза или обрезанного ответа найденное по строке неполно, и «обработано» ей не ставится.
    // Отказ «неверные параметры» сбоем не считается — повтор ничего не изменит.
    let complete = true;
    /** Поиск по ФИО исходной строки, оказавшийся неоднозначным (ListAmbiguity), и что с ним делать. */
    let unclear: { query: PlannedListRow['queries'][number]; rule: ListAmbiguity } | null = null;
    for (let i = 0; i < row.queries.length; i++) {
      // Запрос был, а ответа нет: исполнитель бросил шаг после сбоев (его предел maxFails считан на начало шага и
      // успехом внутри шага не сбрасывается). Поиск не выполнялся — строка неполна, это не «неверные параметры».
      if (!outcomes[i] && callOf(row.queries[i]!)) {
        v.errors++;
        complete = false;
        continue;
      }
      const res = outcomes[i] ?? { ok: false as const, error: `неизвестный вид поиска ${row.queries[i]!.kind}`, code: GATEWAY_BAD_PARAMS };
      if (res.ok) {
        let got = leaksOf(res.body);
        this.fails = 0;
        const cut = (res.body as { job?: { truncated?: unknown } } | null)?.job?.truncated === true;
        // Поиск по ФИО с правилом «только единственный вариант». У заданий, поставленных раньше, правил нет.
        const query = row.queries[i]!;
        // При записи в сам исходный список правило действует всегда: из нескольких людей в строку писать некого.
        const rule = req.ambiguity?.[query.variant] ?? (inPlace(req) && query.kind === 'name' ? 'skip' : undefined);
        if (rule) {
          const person = singlePerson(got);
          // По обрезанному ответу нельзя сказать, что человек один: остальные могли не поместиться.
          if (person.state === 'single' && !cut) {
            persons.push(person.leaks);
            got = [];
          } else if (person.state !== 'none') {
            unclear ??= { query, rule };
            got = [];
            // Несколько вариантов видно и в неполном ответе: полный ничего бы не изменил — строка не считается неполной.
            if (person.state === 'many') continue;
          }
        }
        leaks.push(...got);
        // Шлюз отдал не все записи (предел числа или времени): найденное пишется, но строка обработана не полностью.
        if (cut) {
          v.truncated++;
          complete = false;
        }
        continue;
      }
      v.errors++;
      if (res.code === GATEWAY_BAD_PARAMS) continue;
      complete = false;
      // Шлюз ответил, но ответ не поместился в запрос воркера к сайту: это не сбой шлюза, следующая строка пройдёт.
      if (res.code === GATEWAY_TOO_BIG) continue;
      if (++this.fails >= MAX_FAILS_IN_ROW) {
        return failed(`Поиск остановлен на строке ${row.pos}: шлюз ${MAX_FAILS_IN_ROW} раз подряд ответил ошибкой — ${res.error}`);
      }
    }

    t.searches += row.queries.length;
    for (const card of [...leaks, ...persons.flat()]) t.tuples += card.tuples?.length ?? 0;
    lap('parse');
    if (inPlace(req)) {
      if (unclear) v.ambiguous++;
      await this.fillRow(deps, target, row, bestLeakRow(leaks, cols, persons), lap);
      await this.finishRow(deps, row, complete, lap);
      return null;
    }
    const folded = aggregateLeakTuples(leaks, cols, { one: persons });
    t.folded += folded.length;
    const hits = folded.length;
    if (unclear) {
      v.ambiguous++;
      // Данные исходного списка — отдельной строкой, только если другие поиски по этой строке ничего не дали: у
      // найденных ими строк колонки из исходного списка и так заполнены.
      if (unclear.rule === 'source' && !hits) {
        const cells = listPersonCells(listQueryPerson(unclear.query), cols);
        if (Object.keys(cells).length || row.copied) folded.push(cells);
      }
    }
    // Ничего не нашлось — строка из данных исходного списка (keepUnfound). Только когда все поиски ответили: после
    // сбоя шлюза строка не обработана, и её найдёт повторный поиск. У заданий, поставленных раньше, настройки нет.
    const unfound = !!req.keepUnfound && !hits && !unclear && complete && (!!row.own || !!row.copied);
    if (unfound) folded.push(row.own ?? {});
    lap('fold');
    // Фильтр строк результата: возраст считается на момент записи строки.
    const now = new Date();
    // Ячейки из исходного списка — до фильтра: условия применимы и к ним.
    const found = folded
      .map((cells) => ({ ...cells, ...row.copied }))
      .filter((cells) => listRowPasses(cells, req.checks, listCheckColumns(cols, copied), now));
    v.rejected += folded.length - found.length;
    // Соседние строки исходного списка, по которым искать нечего (keepUnfound): их данные пишутся вместе с этой
    // строкой, по порядку исходного списка; фильтр действует и на них. id — по номеру их собственной строки.
    const bare = (list: PlannedListRow['before']): ListRow[] => (req.keepUnfound ? list ?? [] : [])
      .filter((x) => listRowPasses(x.cells, req.checks, listCheckColumns(cols, copied), now))
      .map((x) => ({ id: resultRowId(task, x.pos, 0), cells: x.cells }));
    const [before, after] = [bare(row.before), bare(row.after)];
    v.rejected += (row.before?.length ?? 0) + (row.after?.length ?? 0) - before.length - after.length;
    lap('filter');
    const { rowCount } = await this.sweepRetry(deps, target, row.pos);
    if (found.length + before.length + after.length) {
      // Найденное по строке не помещается целиком — не пишется ничего и строка не считается обработанной: продолжение
      // (с другим или очищенным списком) начнётся с неё, а не потеряет остаток.
      if (rowCount + found.length + before.length + after.length > LIST_MAX_ROWS) {
        return failed(`В списке результатов достигнут предел в ${LIST_MAX_ROWS} строк — поиск остановлен на строке ${row.pos}`);
      }
      const added: ListRow[] = [...before, ...found.map((cells, n) => ({ id: resultRowId(task, row.pos, n), cells })), ...after];
      v.bare += before.length + after.length + (unfound && found.length ? 1 : 0);
      await deps.lists.addRows(req.targetId, added);
      v.written += added.length;
      t.written += added.length;
      t.writes++;
      lap('write');
      // Строка из одних данных исходного списка — не находка.
      if (hits) v.found++;
    }
    await this.finishRow(deps, row, complete, lap);
    return null;
  }

  /**
   * Список результатов — сам исходный: найденное дописывается в ячейки строки, по которой шёл поиск (fillListCells).
   * Строка читается заново: её могли поправить или удалить, пока шёл поиск. Фильтр смотрит на строку, какой она станет.
   */
  private async fillRow(deps: Deps, target: DataListHead, row: PlannedListRow, best: Record<string, string> | null, lap: Lap) {
    const { v, spent: t } = this;
    const { req, cols } = this.task.params as Params;
    if (best) t.folded++;
    lap('fold');
    const now = best && (await deps.lists.row(req.targetId, row.id));
    if (!best || !now) return;
    v.found++;
    const fresh = fillListCells(now.cells, best, cols);
    if (!Object.keys(fresh).length) return;
    const passes = listRowPasses({ ...now.cells, ...fresh }, req.checks, inPlaceCheckColumns(cols, target.columns), new Date());
    lap('filter');
    if (!passes) {
      v.rejected++;
      return;
    }
    await deps.lists.setCells(req.targetId, Object.entries(fresh).map(([columnId, value]) => ({ rowId: row.id, columnId, value })));
    v.written++;
    t.written++;
    t.writes++;
    lap('write');
  }

  /** Строка обработана: отметка флагом в исходном списке и ход. */
  private async finishRow(deps: Deps, row: PlannedListRow, complete: boolean, lap: Lap) {
    const { task, v, spent: t } = this;
    const { req } = task.params as Params;
    // Всё найденное по строке записано (отсеянное фильтром в список и не должно попасть) — строка обработана.
    if (complete && req.markColumnId) {
      await deps.lists.setCells(req.sourceId, [{ rowId: row.id, columnId: req.markColumnId, value: '1' }]);
      v.marked++;
      t.marks++;
      lap('mark');
    }
    v.done++;
    v.lastRow = row.pos;
    if (v.done % 100 === 0) console.log(`list-search ${task.id}: строк ${v.done} из ${v.total} (последняя — ${row.pos}), записано ${v.written}`);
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
      const token = owner && (await deps.bot.getAccess(owner.tgId)).active ? await deps.bot.getApiToken(owner.tgId) : null;
      if (!token) return failed('У аккаунта нет токена API — поиск списком остановлен');
      const [source, target] = await Promise.all([deps.lists.head(req.sourceId), deps.lists.head(req.targetId)]);
      if (!source || !can(task.ownerId, req.markColumnId ? 'edit' : 'read', source)) return failed('Исходный список больше недоступен — поиск списком остановлен');
      if (!target || !can(task.ownerId, 'edit', target)) return failed('Список результатов больше недоступен для правки — поиск списком остановлен');
      const changed = columnsChanged(task.params as Params, source, target);
      if (changed) return failed(changed);
      const rows = (await deps.tasks.plan(task.id)) as PlannedListRow[] | null;
      if (!Array.isArray(rows)) return failed('План поиска списком не найден — запустите поиск заново');
      if (v.done) console.log(`list-search ${task.id}: продолжение со строки плана ${v.done + 1} из ${rows.length}`);
      return new ListSearchRun(deps, task, token, rows, v);
    },
    async exec(run, unit, signal) {
      const r = run as ListSearchRun;
      r.execStarts();
      const started = Date.now();
      try {
        return await execGatewayWork(deps, r.context.token, unit.work as GatewayWork, signal);
      } finally {
        r.execTook(Date.now() - started);
      }
    },
    notification: (_task, end, lang) => listSearchNotification(lang, end.state, end.progress as Progress, config.siteUrl),
  };
}

/**
 * Проверяет запрос теми же правилами, что и страница, и ставит задание в очередь. Права: исходный список — чтение
 * (правка, если в нём отмечаются обработанные строки), список результатов — правка. clear — строки списка результатов
 * удаляются до постановки задания.
 */
export async function startListSearch(deps: Deps, user: { id: string; tgId: string }, input: ListSearchRequest): Promise<ListSearchJobView> {
  // В исходный список найденное дописывается по месту: новых строк нет, и настройки о них не действуют. Главное —
  // targetMode: «очистить» стёрло бы сам исходный список.
  const same = inPlace(input);
  const req: ListSearchRequest = same ? { ...input, targetMode: null, keepUnfound: false, copies: [], ambiguity: {} } : input;
  const busy = () => new ListSearchRefused('LIST_SEARCH_BUSY');
  // Быстрый отказ до чтения списков; от двух одновременных запусков защищает сама очередь (TaskBusy).
  const last = await deps.tasks.latest(user.id, LIST_SEARCH_KIND);
  if (last && (last.state === 'queued' || last.state === 'running')) throw busy();

  const bad = (why: string) => new ListSearchRefused(`LIST_SEARCH_BAD: ${why}`);
  const [source, target] = await Promise.all([deps.lists.get(req.sourceId), deps.lists.get(req.targetId)]);
  if (!source || !can(user.id, 'read', source)) throw bad('исходный список недоступен');
  if (!target || !can(user.id, 'edit', target)) throw bad('список результатов недоступен для правки');

  const variants = chosenListVariants(source.columns, req.variants, req.phoneKinds);
  if (!variants.length) throw bad('не выбран вариант поиска');
  if (!req.phoneKinds.length && variants.some(isPhoneVariant)) throw bad('для поиска по телефону не выбран вид номеров');
  if (Object.keys(req.ambiguity).some((id) => !variants.some((v) => v.id === id && isNameVariant(v)))) {
    throw bad('правило единственного варианта задано не для отмеченного поиска по ФИО');
  }
  if (req.filter.cond && !listConditionValid(source.columns, req.filter.cond.columnId)) throw bad('колонки условия допуска нет в исходном списке');
  if (req.markColumnId) {
    if (!listMarkColumns(source.columns).some((c) => c.id === req.markColumnId)) throw bad('колонки-флага для отметки обработанных строк нет в исходном списке');
    if (!can(user.id, 'edit', source)) throw bad('исходный список недоступен для правки — поставить флаг в нём нельзя');
  }
  const copiesProblem = listCopiesProblem(req.copies, source.columns, target.columns);
  if (copiesProblem === 'column') throw bad('колонки, которую надо взять из исходного списка, нет в одном из списков');
  if (copiesProblem === 'type') throw bad('флаг и цветовую метку можно взять только в колонку того же типа');
  if (copiesProblem === 'locked') throw bad('колонка списка результатов неизменяемая — взять в неё из исходного списка нельзя');
  if (copiesProblem === 'twice') throw bad('в одну колонку списка результатов взяты две колонки исходного');
  const copied = target.columns.filter((c) => req.copies.some((x) => x.to === c.id)).map(({ id, type }) => ({ id, type }));
  const cols = listResultColumns(target.columns, new Set(req.columns), req.mapping, req.copies, req.foldAddrs);
  if (!cols.length) throw bad('в списке результатов нет колонок, которые заполняет поиск');
  const checksProblem = listChecksProblem(req.checks, same ? inPlaceCheckColumns(cols, target.columns) : listCheckColumns(cols, copied));
  if (checksProblem === 'age') throw bad('для условия по возрасту в списке результатов нужна колонка даты рождения');
  if (checksProblem === 'column') throw bad('условие фильтра ссылается на колонку, которую поиск не заполняет');
  if (!same && target.rows.length && !req.targetMode) throw bad('список результатов не пуст');

  // Строки без значения для отмеченных вариантов и не прошедшие условие в поиск не идут.
  const { rows, skipped } = planListRows(source.rows, req.filter, variants, req.copies, target.columns, { source: source.columns, cols, keep: req.keepUnfound });
  if (!rows.length) throw new ListSearchRefused('LIST_SEARCH_NO_ROWS');

  const token = await deps.bot.getApiToken(user.tgId);
  if (!token) throw new ListSearchRefused('NO_API_TOKEN');


  const params: Params = { req, sourceTitle: source.title, targetTitle: target.title, cols, copied };
  const progress: Progress = { ...ZERO, total: rows.length, skipped };
  // На связи воркер владельца (или общий) — сайт даёт ему фору; не взял никто — исполнит сам.
  const headStart = appConfig.workers.enabled && appConfig.api.enabled && (await deps.workers.online(user.id, CAPABILITY, WORKER_ONLINE_MS));
  const task = await deps.atomic({ kind: 'lists', ids: [source.id, target.id], userId: user.id, enqueue: true }, async (tx) => {
    const now = await current(tx, user.id, params, token);
    if (typeof now === 'string') throw bad(now === NO_RIGHTS ? 'доступ изменился' : 'колонки списка изменились — обновите страницу');
    const queued = await tx.tasks.create({
      id: newId(), kind: LIST_SEARCH_KIND, ownerId: user.id, params, plan: rows, progress,
      siteDelayMs: headStart ? WORKER_HEAD_START_MS : 0,
    });
    if (target.rows.length && req.targetMode === 'clear') await tx.lists.removeRows(target.id, target.rows.map((r) => r.id));
    return queued;
  }).catch((e: unknown) => {
    throw e instanceof TaskBusy ? busy() : e;
  });
  console.log(`list-search ${task.id}: в очереди — строк ${rows.length} (пропущено отбором ${skipped}), вариантов ${variants.length}, колонок ${cols.length}${copied.length ? ` + ${copied.length} из исходного` : ''}${headStart ? '; фора воркеру' : ''}`);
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
