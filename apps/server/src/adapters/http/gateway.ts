import { TG_BYNAME_PATH, TG_BYNIK_PATH, type TgTracking, type TgTrackingChange } from '@ft/shared';
import { alert } from '../../alerting.ts';
import type { AppConfig } from '@ft/config';
import { GatewayError, type GatewayAnswer, type GatewayStats, type SearchGateway } from '../../ports.ts';

// Клиент dsstalker-api-gate. Повторяет поведение клиента бота (app/api/client.py, overload.py):
//  • Authorization — UUID-токен пользователя как есть, без «Bearer»;
//  • ошибки приходят с HTTP 200 в теле {"error":{"code","text"}}; 401 — токен не принят, 503 — БД токенов недоступна;
//  • код 5 (перегрузка) — повторы до 10 с с растущей паузой; 6 — обслуживание БД; 8 — результат задачи устарел;
//  • тяжёлый поиск отвечает job.state = "need-db-request" и опрашивается через …/v1/job.results?jobid=N.
// Шлюз пропускает с одного токена не чаще одного запроса за [limits] min-msec-between-reqs (1 с),
// а опрос одной задачи — не чаще min-msec-between-job-results. Клиент сам выдерживает эти интервалы,
// чтобы не получать отказы:
//  • интервалы берутся у самого шлюза — GET /limits (min_msec_between_reqs, min_msec_between_job_results,
//    max_sequence_length), ответ действует LIMITS_TTL_MS; пока его нет (старый шлюз, сбой) — [api] min-interval-ms;
//  • интервал считается, как у шлюза, от отправки предыдущего принятого запроса (а не от его ответа — иначе
//    длительность поиска терялась бы на каждом запросе); отказ окно шлюза не сдвигает — не сдвигает и здесь;
//  • коды последовательности: каждый успешный ответ несёт "sequence-code"; следующий запрос того же токена с этим
//    кодом в заголовке Sequence-Code интервал не ждёт. Цепочка — до max_sequence_length запросов (считая первый),
//    после неё интервал отсчитывается от последнего. Так три поиска подряд идут без пауз;
//  • отказ «перегрузка» (код 5) — повтор через короткую растущую паузу, до 10 с.

type Api = AppConfig['api'];

interface Body {
  error?: { code?: number | string; text?: string };
  job?: { id?: number | string; state?: string };
  ids?: (number | string)[];
  users?: { name: string; tgid: number }[];
  groups?: { count: number }[];
  truncated?: boolean;
  trackings?: { tgid: number; created_at: string; frozen: boolean; notify_alias?: string; comments_taked_at: string; likes_taked_at: string }[];
  changes?: { tgid: number; comments_changed_at?: string; likes_changed_at?: string; user_attrs_changed_at?: string }[];
  'sequence-code'?: number;
}

const ERRORS: Record<string, string> = {
  '1': 'Нет доступа к этому поиску',
  '2': 'Неверные параметры запроса',
  '3': 'Неизвестная задача',
  '4': 'База данных поиска недоступна, попробуйте позже',
  '5': 'Система перегружена, попробуйте повторить запрос через несколько минут',
  '6': 'База данных временно на обслуживании. Повторите запрос через 20–30 минут',
  '7': 'API-сервер перезапускается, повторите запрос через минуту',
  '8': 'Результат устарел — повторите запрос',
};

const OVERLOAD_RETRY_MS = 10_000;
/** Паузы перед повторами после отказа «перегрузка»: растут от короткой (отказ мог быть мгновенным — занят слот токена). */
const OVERLOAD_PAUSES_MS = [250, 500, 1_000, 2_000];
const SPACING_MARGIN_MS = 50;
/** Сколько действует ответ /limits (и сколько не повторяется неудавшийся запрос за ним). */
const LIMITS_TTL_MS = 10 * 60_000;
/** Первый повтор /limits после сбоя. */
const LIMITS_RETRY_MS = 60_000;
const LIMITS_PATH = '/limits';
const TG_SUMMARY_PATH = '/tgcmnts/v1/comments.summary';
const TRACKINGS = '/tgcmnts/v1/trackings';

/** Что клиенту нужно из /limits. */
interface Limits {
  reqMs: number;
  jobResultsMs: number;
  /** Сколько запросов в цепочке кодов последовательности; 0 — без предела. */
  maxSeq: number;
}

/** Очередь запросов токена. */
interface Lane {
  tail: Promise<void>;
  /** Когда отправлен последний запрос, который шлюз не отклонил как слишком ранний. */
  last: number;
  pending: number;
  /** Код последовательности из последнего ответа и сколько запросов уже в его цепочке; null — кода нет. */
  seq: { code: number; len: number } | null;
  /** На что ушло время (для отчётов длительных заданий); пропадает вместе с очередью. */
  stats: GatewayStats;
}

const zeroStats = (): GatewayStats => ({ requests: 0, chained: 0, refused: 0, waitMs: 0, httpMs: 0, pauseMs: 0, polls: 0, pollMs: 0 });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Как часто просматривать lanes/polls на предмет забытых записей. */
const SWEEP_MS = 60_000;
/** Очередь токена без запросов дольше этого — удаляется (следующий запрос заведёт новую). */
const LANE_IDLE_MS = 10 * 60_000;

export class HttpGateway implements SearchGateway {
  /** Очередь запросов по токену: следующий уходит не раньше, чем через minIntervalMs после предыдущего. */
  private lanes = new Map<string, Lane>();
  /**
   * Опрос задач: время последнего и запрос в полёте — повторный вызов не дублирует запрос. У каждого токена свой:
   * одинаковые поиски разных пользователей шлюз сводит в одно задание, а отказ по токену касается только его, и
   * интервал опроса шлюз считает для каждого токена отдельно.
   */
  private polls = new Map<string, { last: number; inflight?: Promise<GatewayAnswer> }>();
  private lastSweep = 0;
  /** Пределы шлюза (общие для всех токенов); null — ещё не получены или шлюз их не отдаёт. */
  private limits: Limits | null = null;
  private limitsAt = 0;
  private limitsFails = 0;
  private limitsInflight: Promise<void> | null = null;

  constructor(private api: Api) {}

  /**
   * Записи об опросах, которые никто не завершил (задача истекла по таймауту сервера, клиент ушёл), и очереди
   * токенов без запросов убираются по возрасту — иначе обе карты росли бы до перезапуска. Очередь удаляется
   * только пустой: у запроса в ней есть своя ссылка на lane, и новая запись в карте сбила бы ему интервал.
   */
  private sweep() {
    const now = Date.now();
    if (now - this.lastSweep < SWEEP_MS) return;
    this.lastSweep = now;
    for (const [k, p] of this.polls) if (!p.inflight && now - p.last > this.api.jobTimeoutMs) this.polls.delete(k);
    for (const [k, l] of this.lanes) if (!l.pending && now - l.last > LANE_IDLE_MS) this.lanes.delete(k);
  }

  private lane(key: string): Lane {
    this.sweep();
    const lane = this.lanes.get(key) ?? { tail: Promise.resolve(), last: 0, pending: 0, seq: null, stats: zeroStats() };
    this.lanes.set(key, lane);
    return lane;
  }

  /** Интервал между запросами токена: по /limits шлюза, пока его нет — настроенный. */
  private reqInterval(): number {
    return (this.limits?.reqMs ?? this.api.minIntervalMs) + SPACING_MARGIN_MS;
  }

  /** Интервал между опросами одной задачи. */
  private pollInterval(): number {
    return (this.limits?.jobResultsMs ?? this.api.minIntervalMs) + SPACING_MARGIN_MS;
  }

  /**
   * Пределы шлюза: запрашиваются токеном первого же запроса и обновляются раз в LIMITS_TTL_MS. /limits — обычный
   * вызов API (идёт в очереди токена, занимает интервал). Не ответил или шлюз старый — работаем по настройке.
   */
  private async ensureLimits(token: string): Promise<void> {
    if (Date.now() - this.limitsAt < LIMITS_TTL_MS) return;
    this.limitsInflight ??= (async () => {
      try {
        const body = (await this.request(token, LIMITS_PATH, {}, true)) as Record<string, unknown>;
        const num = (k: string) => (Number.isInteger(body[k]) && (body[k] as number) >= 0 ? (body[k] as number) : null);
        const [reqMs, jobResultsMs, maxSeq] = [num('min_msec_between_reqs'), num('min_msec_between_job_results'), num('max_sequence_length')];
        if (reqMs === null || jobResultsMs === null) throw new Error('в ответе нет интервалов');
        const next: Limits = { reqMs, jobResultsMs, maxSeq: maxSeq ?? 1 };
        const was = this.limits;
        if (!was || was.reqMs !== next.reqMs || was.jobResultsMs !== next.jobResultsMs || was.maxSeq !== next.maxSeq) {
          console.log(`gateway: пределы шлюза — запросы раз в ${next.reqMs} мс, опрос задачи раз в ${next.jobResultsMs} мс, цепочка ${next.maxSeq || 'без предела'}`);
        }
        this.limits = next;
        this.limitsFails = 0;
      } catch (e) {
        if (this.limitsFails === 0) console.log(`gateway: ${LIMITS_PATH} не получен (${(e as Error).message}) — интервал по [api] min-interval-ms = ${this.api.minIntervalMs}`);
        this.limitsFails++;
      } finally {
        // После сбоя — повтор не через LIMITS_TTL_MS, а скоро (минута, дальше вдвое реже): разовый сбой первого запроса
        // не оставляет клиент на десять минут без пределов шлюза и цепочек кодов последовательности.
        const wait = this.limitsFails ? Math.min(LIMITS_TTL_MS, LIMITS_RETRY_MS * 2 ** (this.limitsFails - 1)) : LIMITS_TTL_MS;
        this.limitsAt = Date.now() - LIMITS_TTL_MS + wait;
        this.limitsInflight = null;
      }
    })();
    await this.limitsInflight;
  }

  /**
   * Запрос в очереди токена: ждёт интервал от предыдущего принятого запроса или, если цепочка кодов
   * последовательности не исчерпана, уходит сразу с кодом. Отказ «перегрузка» окно не сдвигает и цепочку обрывает.
   */
  private request(token: string, path: string, params: Record<string, string>, quiet = false): Promise<Body> {
    const lane = this.lane(token);
    lane.pending++;
    const run = lane.tail.then(async () => {
      const maxSeq = this.limits?.maxSeq ?? 1;
      const until = lane.last + this.reqInterval();
      let code: number | undefined;
      if (Date.now() < until) {
        if (lane.seq && (maxSeq === 0 || lane.seq.len < maxSeq)) code = lane.seq.code;
        else {
          const wait = until - Date.now();
          await sleep(wait);
          lane.stats.waitMs += wait;
        }
      }
      const len = code === undefined ? 1 : lane.seq!.len + 1;
      lane.seq = null;
      const sent = Date.now();
      let moved = true;
      try {
        const body = await this.fetchJson(token, path, params, code, quiet);
        moved = String(body.error?.code ?? '') !== '5';
        if (!moved) lane.stats.refused++;
        const next = body['sequence-code'];
        if (moved && typeof next === 'number') lane.seq = { code: next, len };
        return body;
      } finally {
        if (moved) lane.last = sent;
        lane.pending--;
        lane.stats.requests++;
        if (code !== undefined) lane.stats.chained++;
        lane.stats.httpMs += Date.now() - sent;
      }
    });
    lane.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async fetchJson(token: string, path: string, params: Record<string, string>, seqCode?: number, quiet = false): Promise<Body> {
    const url = new URL(this.api.baseUrl + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        headers: { Authorization: token, Accept: 'application/json', ...(seqCode === undefined ? {} : { 'Sequence-Code': String(seqCode) }) },
        signal: AbortSignal.timeout(this.api.timeoutMs),
      });
      // Тело — здесь же: связь рвётся и время выходит и посреди ответа, это тот же сбой связи.
      text = await res.text();
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === 'TimeoutError';
      // В алерт — путь метода шлюза, без параметров: в них то, что искал пользователь.
      alert(timeout ? 'gateway:timeout' : 'gateway:down', timeout ? `API-шлюз не ответил вовремя (${path})` : `API-шлюз недоступен (${path}): ${err.message}`);
      throw new GatewayError(timeout ? 'API-сервер не ответил вовремя' : `API-сервер недоступен: ${err.message}`);
    }
    if (res.status === 401) throw new GatewayError('API-сервер не принял токен пользователя (401)', '401');
    if (res.status === 503) {
      alert('gateway:503', `API-шлюз не может проверить токен: его БД токенов недоступна (503, ${path})`);
      throw new GatewayError('API-сервер не может проверить токен, повторите позже (503)', '503');
    }
    try {
      return JSON.parse(text) as Body;
    } catch {
      // Тело ответа в алерт не идёт: в нём может быть что угодно, в том числе найденные данные.
      if (!quiet) alert('gateway:bad-answer', `API-шлюз ответил не JSON: HTTP ${res.status} (${path})`);
      throw new GatewayError(`API-сервер вернул ${res.status}: ${text.slice(0, 200)}`);
    }
  }

  /** Запрос с интервалом по токену и повторами при перегрузке (код 5), как retry_overload бота. */
  private async call(token: string, path: string, params: Record<string, string>): Promise<Body> {
    await this.ensureLimits(token);
    const deadline = Date.now() + OVERLOAD_RETRY_MS;
    for (let attempt = 0; ; attempt++) {
      const body = await this.request(token, path, params);
      const code = body.error ? String(body.error.code ?? '') : null;
      const pause = OVERLOAD_PAUSES_MS[Math.min(attempt, OVERLOAD_PAUSES_MS.length - 1)]!;
      if (code === '5' && Date.now() + pause < deadline) {
        await sleep(pause);
        this.lane(token).stats.pauseMs += pause;
        continue;
      }
      if (code) throw new GatewayError(errorText(code, body.error?.text), code);
      return body;
    }
  }

  private answer(body: Body): GatewayAnswer {
    const jobId = body.job?.id != null ? String(body.job.id) : null;
    const state = body.job?.state;
    if (state === 'done') return { state: 'done', jobId: jobId ?? '', result: body };
    if (state === 'need-db-request' && jobId) return { state: 'running', jobId };
    if (state === 'db-not-avail') return { state: 'failed', jobId, error: ERRORS['4']! };
    return { state: 'failed', jobId, error: `Неожиданный ответ API-сервера: ${JSON.stringify(body).slice(0, 200)}` };
  }

  stats(token: string): GatewayStats | null {
    const lane = this.lanes.get(token);
    return lane ? { ...lane.stats } : null;
  }

  async start(token: string, path: string, params: Record<string, string>): Promise<GatewayAnswer> {
    try {
      return this.answer(await this.call(token, path, params));
    } catch (e) {
      if (e instanceof GatewayError) return { state: 'failed', jobId: null, error: e.message, code: Number(e.code) || undefined };
      throw e;
    }
  }

  async poll(token: string, service: 'ruleaks' | 'tgcmnts', jobId: string): Promise<GatewayAnswer> {
    this.sweep();
    const key = `${service}:${jobId}:${token}`;
    const p = this.polls.get(key) ?? { last: 0 };
    this.polls.set(key, p);
    if (p.inflight) return p.inflight;
    // Слишком рано для шлюза — считаем, что задача ещё выполняется, без запроса.
    if (Date.now() - p.last < this.pollInterval()) return { state: 'running', jobId };
    p.inflight = (async () => {
      const sent = Date.now();
      try {
        const body = await this.fetchJson(token, `/${service}/v1/job.results`, { jobid: jobId });
        const code = body.error ? String(body.error.code ?? '') : null;
        if (code === '5') return { state: 'running' as const, jobId }; // перегрузка — спросим в следующий раз
        if (code) {
          this.polls.delete(key);
          return { state: 'failed' as const, jobId, error: errorText(code, body.error?.text), code: Number(code) || undefined };
        }
        const ans = this.answer(body);
        if (ans.state !== 'running') this.polls.delete(key);
        return ans;
      } catch (e) {
        if (!(e instanceof GatewayError)) throw e;
        // Токен отозван — задача завершается ошибкой (как при старте), иначе клиент опрашивал бы её до таймаута.
        if (e.code === '401') {
          this.polls.delete(key);
          return { state: 'failed' as const, jobId, error: e.message, code: 401 };
        }
        return { state: 'running' as const, jobId }; // сеть мигнула — повторим
      } finally {
        p.last = Date.now();
        p.inflight = undefined;
        const stats = this.lane(token).stats;
        stats.polls++;
        stats.pollMs += Date.now() - sent;
      }
    })();
    return p.inflight;
  }

  async tgIdsByNik(token: string, nik: string): Promise<string[]> {
    const body = await this.call(token, TG_BYNIK_PATH, { nik });
    return [...new Set((body.ids ?? []).map(String))];
  }

  async tgUsersByName(token: string, name: string) {
    const body = await this.call(token, TG_BYNAME_PATH, { name });
    return { users: (body.users ?? []).map((u) => ({ id: String(u.tgid), name: u.name })), truncated: body.truncated === true };
  }

  async tgCommentCount(token: string, tgid: string): Promise<number> {
    const body = await this.call(token, TG_SUMMARY_PATH, { tgid });
    const counts = Array.isArray(body.groups) ? body.groups.map((g) => g.count) : null;
    if (!counts?.every((n) => Number.isSafeInteger(n) && n >= 0)) throw new GatewayError('Неожиданный ответ API-сервера');
    return counts.reduce((a, b) => a + b, 0);
  }

  async trackings(token: string): Promise<TgTracking[]> {
    const body = await this.call(token, `${TRACKINGS}.get`, {});
    return (body.trackings ?? []).map((x) => ({
      tgid: String(x.tgid),
      createdAt: x.created_at,
      frozen: x.frozen,
      notifyAlias: x.notify_alias || null,
      commentsAt: x.comments_taked_at,
      likesAt: x.likes_taked_at,
    }));
  }

  async trackingChanges(token: string): Promise<TgTrackingChange[]> {
    const body = await this.call(token, `${TRACKINGS}.check`, {});
    return (body.changes ?? []).map((x) => ({
      tgid: String(x.tgid),
      comments: x.comments_changed_at || null,
      likes: x.likes_changed_at || null,
      attrs: x.user_attrs_changed_at || null,
    }));
  }

  async trackingAdd(token: string, tgid: string) {
    await this.call(token, `${TRACKINGS}.add`, { tgid });
  }

  async trackingFreeze(token: string, tgid: string, frozen: boolean) {
    await this.call(token, `${TRACKINGS}.${frozen ? 'freeze' : 'unfreeze'}`, { tgid });
  }

  async trackingDelete(token: string, tgid: string) {
    await this.call(token, `${TRACKINGS}.delete`, { tgid });
  }
}

function errorText(code: string, text?: string): string {
  const known = ERRORS[code];
  // Для неверных параметров текст шлюза полезнее общего (какой параметр и почему).
  if (code === '2' && text) return `${known}: ${text}`;
  return known ?? `Ошибка API-сервера ${code}${text ? `: ${text}` : ''}`;
}
