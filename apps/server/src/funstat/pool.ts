import { funstatInWork, type FunstatTokenUsage } from '@ft/shared';
import { alert } from '../alerting.ts';
import type { FunstatTokenRecord, FunstatTokenRepo } from '../ports.ts';
import { checkOfAnswer, funstatRequest, type FunstatCheck, type FunstatParams } from './request.ts';

// Пул JWT токенов API FunStat: любой запрос сервера к FunStat идёт через get() — пул выбирает токен и выдерживает
// лимит частоты каждого (rate_limit его строки в таблице администратора).
//
// Очередь. Запросы получают токены по одному, в порядке обращения. Первый в очереди берёт токен, который освободится
// раньше всех (при равенстве — тот, которым пользовались меньше), и до этого момента ждёт. Место ни за кем не
// бронируется: отменённый запрос ничего не занимает, а правка токена (лимит, выключение) действует сразу.
//
// Лимит частоты. Запросы одного токена расходятся равномерно, через 1/X секунды, и в любую секунду их уходит не
// больше X: таймеры срабатывают неточно, и отставание до LAG_MS навёрстывается, но только в пределах этого окна.
//
// Отказы:
//   401 — токен не действует: помечается в таблице, выходит из работы, запрос уходит другому токену;
//   429 — токену пауза (Retry-After, иначе 1 с и дальше вдвое, до 30 с; сброс первым успехом), запрос повторяется;
//   403 — неоднозначен: так FunStat отвечает и на исправный запрос. Повторы через 1, 3 и 5 с (как в рабочей программе
//         D:\PyProjs\FunStatTgIdsMsgCnts), по возможности другим токеном; потом — ошибка вызывающему;
//   прочее, в том числе «нет ответа» — ошибка вызывающему без повтора: часть методов платные, и запрос, ответ на
//         который потерян, мог быть уже оплачен. Повторять ли его — решает вызывающий.
// Значение токена и искомые значения в журнал и алерты не попадают.

const WINDOW_MS = 1000;
const LAG_MS = 100;
const RATE_PAUSE_MS = 1000;
const RATE_PAUSE_MAX_MS = 30_000;
const FORBIDDEN_DELAYS_MS = [1000, 3000, 5000];
/** Сколько отказов 429 терпит один вызов. */
const MAX_RATE_HITS = 5;
/** Сколько один вызов готов ждать свободного токена. */
const MAX_WAIT_MS = 30_000;
/** Как долго живёт прочитанный из базы список токенов (правки администратора сбрасывают его сразу). */
const LIST_TTL_MS = 15_000;
/** Проверка токена — бесплатный метод по id из списка бесплатных в описании API; в ответе есть и баланс. */
const CHECK_PATH = '/api/v1/users/994270689/stats_min';

export type FunstatErrorCode = 'NO_TOKENS' | 'BUSY' | 'NET' | 'TIMEOUT' | 'PARSE' | 'API';

/**
 * Запрос к FunStat не удался: NO_TOKENS — в пуле нет годных токенов; BUSY — свободного токена не дождались;
 * NET / TIMEOUT / PARSE — нет ответа (запрос мог быть выполнен и оплачен); API — отказ (status — статус HTTP).
 */
export class FunstatError extends Error {
  constructor(public code: FunstatErrorCode, public status: number | null = null, public detail = '') {
    super(code === 'API' ? `FUNSTAT_API: ${status} ${detail}` : `FUNSTAT_${code}`);
  }
}

interface Runtime {
  /** Когда по равномерному расписанию можно слать следующий запрос. */
  nextAt: number;
  /** Время отправок за последнюю секунду. */
  sent: number[];
  pausedUntil: number;
  rateHits: number;
  requests: number;
  lastUsedAt: number | null;
  balance: number | null;
}

/** Обещание, которое отмена прерывает, не дожидаясь его. */
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    void p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

const sleep = (ms: number, signal?: AbortSignal) => {
  let timer: NodeJS.Timeout;
  return abortable(new Promise<void>((r) => { timer = setTimeout(r, Math.max(1, Math.ceil(ms))); }), signal).finally(() => clearTimeout(timer));
};

export class FunstatPool {
  private rt = new Map<string, Runtime>();
  private cache: { at: number; list: FunstatTokenRecord[] } | null = null;
  /** Конец очереди за токенами. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private repo: FunstatTokenRepo,
    private cfg: { apiUrl: string; timeoutMs: number },
    private log: (msg: string) => void,
  ) {}

  /** Таблицу токенов изменили: список перечитается при следующем запросе. */
  invalidate() {
    this.cache = null;
  }

  /** Токен удалён или его значение заменено: пауза и баланс относились к прежнему. */
  forget(id: string) {
    this.rt.delete(id);
    this.cache = null;
  }

  /** Использование токена с запуска сервера — для таблицы администратора. */
  usage(id: string): FunstatTokenUsage {
    const r = this.rt.get(id);
    return {
      requests: r?.requests ?? 0,
      lastUsedAt: r?.lastUsedAt ? new Date(r.lastUsedAt).toISOString() : null,
      pausedUntil: r && r.pausedUntil > Date.now() ? new Date(r.pausedUntil).toISOString() : null,
      balance: r?.balance ?? null,
    };
  }

  /** Есть ли токен, годный для запроса. */
  async available(): Promise<boolean> {
    return (await this.tokens()).some((t) => funstatInWork(t));
  }

  /**
   * Проверить токен (и выключенный, и просроченный): запрос занимает место в его лимите, как и прочие. В очереди
   * проверка не стоит — она ждёт именно этот токен, и пока он на паузе, остальные запросы шли бы мимо свободных.
   */
  async check(token: FunstatTokenRecord): Promise<FunstatCheck> {
    if (!(await this.reserve(token))) return { state: 'error', code: 429, error: 'токен на паузе: слишком много запросов, повторите проверку позже' };
    const a = await funstatRequest(this.cfg, CHECK_PATH, {}, token.token);
    if (a.ok) this.success(this.runtime(token.id), a.body);
    return checkOfAnswer(a);
  }

  /**
   * Запрос к API FunStat токеном из пула: path — путь метода (/api/v1/…). Ответ — тело как есть и id токена, которым
   * он получен. Ошибки — FunstatError. maxWaitMs — сколько ждать свободного токена.
   */
  async get(path: string, params: FunstatParams = {}, opts: { signal?: AbortSignal; maxWaitMs?: number } = {}): Promise<{ body: unknown; tokenId: string }> {
    const deadline = Date.now() + (opts.maxWaitMs ?? MAX_WAIT_MS);
    const refused = new Set<string>();
    let forbidden = 0;
    let rateHits = 0;
    let last: FunstatError | null = null;

    for (;;) {
      let token: FunstatTokenRecord;
      try {
        token = await this.acquire({ deadline, avoid: refused, signal: opts.signal });
      } catch (e) {
        // Отказ последнего токена говорит больше, чем «токенов не осталось».
        throw e instanceof FunstatError && last ? last : e;
      }
      const a = await funstatRequest(this.cfg, path, params, token.token, opts.signal);
      const r = this.runtime(token.id);
      if (a.ok) {
        this.success(r, a.body);
        return { body: a.body, tokenId: token.id };
      }
      if (a.status === null) throw new FunstatError(a.error);

      last = new FunstatError('API', a.status, a.error);
      if (a.status === 401) {
        await this.retire(token, checkOfAnswer(a));
      } else if (a.status === 429) {
        // Отказы на запросы, ушедшие вместе, — один случай: пауза от них не удваивается.
        if (r.pausedUntil <= Date.now()) {
          const ms = a.retryAfterMs ?? Math.min(RATE_PAUSE_MAX_MS, RATE_PAUSE_MS * 2 ** r.rateHits);
          r.rateHits++;
          r.pausedUntil = Date.now() + ms;
          this.log(`funstat: токен ${token.id} — слишком много запросов (429), пауза ${Math.ceil(ms / 1000)} с`);
        }
        if (++rateHits >= MAX_RATE_HITS) throw last;
      } else if (a.status === 403 && forbidden < FORBIDDEN_DELAYS_MS.length) {
        refused.add(token.id);
        await sleep(FORBIDDEN_DELAYS_MS[forbidden++]!, opts.signal);
      } else {
        throw last;
      }
    }
  }

  /**
   * Место в лимите именно этого токена, мимо очереди: ближайшее свободное время занимается сразу, чтобы поток
   * запросов пула не отодвигал его снова и снова. false — токен на паузе дольше, чем готов ждать один вызов.
   */
  private async reserve(token: FunstatTokenRecord): Promise<boolean> {
    const deadline = Date.now() + MAX_WAIT_MS;
    const r = this.runtime(token.id);
    const slot = this.freeAt(token, Date.now());
    if (slot > deadline) return false;
    r.nextAt = slot + WINDOW_MS / token.rateLimit;
    for (;;) {
      const now = Date.now();
      // Пока ждали, токен могли поставить на паузу или заполнить его секунду.
      const at = Math.max(slot, this.blockedUntil(token, now));
      if (at <= now) {
        this.sentBy(r, now);
        return true;
      }
      if (at > deadline) return false;
      await sleep(Math.min(at - now, 1000));
    }
  }

  private sentBy(r: Runtime, now: number) {
    r.sent.push(now);
    r.requests++;
    r.lastUsedAt = now;
  }

  /**
   * Дождаться очереди и свободного токена и отметить отправку: запрос должен уйти сразу после ответа.
   * avoid — токены, которые брать, только если нет других.
   */
  private async acquire(o: { deadline?: number; avoid?: ReadonlySet<string>; signal?: AbortSignal }): Promise<FunstatTokenRecord> {
    const before = this.tail;
    let release!: () => void;
    // Следующий ждёт и нас, и тех, кто перед нами: отменённый выходит из очереди раньше, чем до него дошли.
    this.tail = Promise.all([before, new Promise<void>((r) => { release = r; })]).then(() => {});
    try {
      await abortable(before, o.signal);
      for (;;) {
        const list = (await this.tokens()).filter((t) => funstatInWork(t));
        if (!list.length) {
          alert('funstat:no-tokens', 'API FunStat: в пуле нет ни одного годного токена — запросы к FunStat не выполняются');
          throw new FunstatError('NO_TOKENS');
        }
        const fresh = list.filter((t) => !o.avoid?.has(t.id));
        const now = Date.now();
        const { token, at } = (fresh.length ? fresh : list)
          .map((t) => ({ token: t, at: this.freeAt(t, now), used: this.runtime(t.id).requests }))
          .reduce((a, b) => (b.at < a.at || (b.at === a.at && b.used < a.used) ? b : a));
        if (Math.max(at, now) > (o.deadline ?? Infinity)) throw new FunstatError('BUSY');
        o.signal?.throwIfAborted();
        if (at <= now) {
          const r = this.runtime(token.id);
          r.nextAt = Math.max(r.nextAt, now - LAG_MS) + WINDOW_MS / token.rateLimit;
          this.sentBy(r, now);
          return token;
        }
        // Не дольше секунды за раз: таблицу токенов могли изменить.
        await sleep(Math.min(at - now, 1000), o.signal);
      }
    } finally {
      release();
    }
  }

  /** Когда этим токеном можно слать запрос; now — уже можно. */
  private freeAt(t: FunstatTokenRecord, now: number): number {
    return Math.max(now, this.runtime(t.id).nextAt, this.blockedUntil(t, now));
  }

  /** До какого времени токен занят помимо равномерного расписания: пауза или заполненная секунда. */
  private blockedUntil(t: FunstatTokenRecord, now: number): number {
    const r = this.runtime(t.id);
    r.sent = r.sent.filter((at) => now - at < WINDOW_MS);
    // Секунда заполнена: ждать, пока из окна выйдет столько отправок, чтобы осталось меньше лимита.
    const full = r.sent.length >= t.rateLimit ? r.sent[r.sent.length - t.rateLimit]! + WINDOW_MS : 0;
    return Math.max(r.pausedUntil, full);
  }

  private success(r: Runtime, body: unknown) {
    r.rateHits = 0;
    const balance = (body as { tech?: { current_ballance?: unknown } | null } | null)?.tech?.current_ballance;
    if (typeof balance === 'number') r.balance = balance;
  }

  /** FunStat токен не принял: состояние — в таблицу, администратору — сообщение. */
  private async retire(token: FunstatTokenRecord, check: FunstatCheck) {
    // Отказы на запросы, ушедшие вместе, приходят пачкой: записывает и сообщает первый.
    if (this.cache && !this.cache.list.some((t) => t.id === token.id && t.token === token.token)) return;
    if (this.cache) this.cache.list = this.cache.list.filter((t) => t.id !== token.id);
    this.log(`funstat: токен ${token.id} выведен из работы: не действует (${check.code})`);
    alert('funstat:token-out', `API FunStat: токен ${token.id} выведен из работы: не действует (${check.code})`);
    try {
      await this.repo.setCheck(token.id, token.token, check);
    } catch (e) {
      this.log(`funstat: не удалось записать состояние токена ${token.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async tokens(): Promise<FunstatTokenRecord[]> {
    if (!this.cache || Date.now() - this.cache.at > LIST_TTL_MS) {
      const list = await this.repo.list();
      // Счётчики токенов, которых больше нет, не копятся.
      const ids = new Set(list.map((t) => t.id));
      for (const id of this.rt.keys()) if (!ids.has(id)) this.rt.delete(id);
      this.cache = { at: Date.now(), list };
    }
    return this.cache.list;
  }

  private runtime(id: string): Runtime {
    let r = this.rt.get(id);
    if (!r) {
      r = { nextAt: 0, sent: [], pausedUntil: 0, rateHits: 0, requests: 0, lastUsedAt: null, balance: null };
      this.rt.set(id, r);
    }
    return r;
  }
}
