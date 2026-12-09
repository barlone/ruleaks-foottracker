import type { VkTokenUsage } from '@ft/shared';
import { alert } from '../alerting.ts';
import type { VkTokenRecord, VkTokenRepo } from '../ports.ts';
import { checkOfError } from './check.ts';
import { vkErrorKind, vkRequest } from './request.ts';

// Пул токенов API VK: любой запрос сервера к VK идёт через call() — пул сам выбирает токен, выдерживает лимит
// частоты на каждый токен и реагирует на ответы VK о флуде. Лимиты и коды — dev.vk.com (api-requests, errors),
// выписка в ARCHITECTURE.md §4.3.
//
// Ротация. В работе токены: включён, не «не действует» и не ждёт капчи / валидации. Каждому отведён свой
// ближайший свободный момент; запрос получает токен, у которого он наступает раньше всех, — так нагрузка
// расходится по пулу равномерно, а простаивавший токен идёт первым.
//
// Лимит частоты. У токена пользователя VK — 3 запроса в секунду. Пул держит запас: не чаще одного запроса в
// [vk-api] min-interval-ms (по умолчанию 500 мс = 2 в секунду), равномерно, без пачек; счёт ведётся от времени
// отправки. Проверка токена из таблицы администратора занимает тот же слот (slot()).
//
// Реакции на ответ VK (vkErrorKind):
//   6  rate       — токену пауза (1 с, дальше вдвое, до 30 с; сбрасывается первым успехом), запрос повторяется
//                   другим токеном или этим же после паузы;
//   9  flood      — метод у этого токена исключается на FLOOD_HOLD_MS, запрос уходит другому токену;
//   29 limit      — суточный лимит метода: метод у токена исключается на LIMIT_HOLD_MS; остальные методы работают;
//   14 captcha, 17 validation — токен выводится из работы и помечается в таблице (состояние captcha / validation):
//                   пройти капчу сервер не может. Возвращает его кнопка «Проверить» у администратора;
//   5, 18, 27, 28 dead — токен помечается «не действует»;
//   1, 10 vk      — сбой VK: повтор после короткой паузы;
//   остальное     — дело в запросе, а не в токене: ошибка уходит вызывающему (VkError 'API').
// Исключённые методы и паузы живут в памяти процесса: после перезапуска VK ответит тем же кодом, и они встанут
// снова. Состояния captcha / validation / invalid пишутся в базу.
//
// Значение токена в журнал и алерты не попадает — только id строки.

const FLOOD_HOLD_MS = 60 * 60_000;
const LIMIT_HOLD_MS = 24 * 60 * 60_000;
const RATE_PAUSE_MS = 1000;
const RATE_PAUSE_MAX_MS = 30_000;
/** Сколько раз один вызов пробует получить ответ (разными токенами). */
const MAX_ATTEMPTS = 8;
/** Сколько один вызов готов ждать свободного токена и ответа в сумме. */
const MAX_WAIT_MS = 30_000;
/** Как долго живёт прочитанный из базы список токенов (правки администратора сбрасывают его сразу). */
const LIST_TTL_MS = 15_000;

/** Состояния, с которыми токен в работу не берётся. Не проверявшийся и «проверить не удалось» — берутся. */
const OUT = new Set(['invalid', 'captcha', 'validation']);

export type VkErrorCode = 'NO_TOKENS' | 'BUSY' | 'NET' | 'TIMEOUT' | 'PARSE' | 'API';

/**
 * Запрос к VK не удался: NO_TOKENS — в пуле нет ни одного годного токена (для этого метода); BUSY — все на паузе
 * дольше, чем вызов готов ждать; NET / TIMEOUT / PARSE — нет ответа VK; API — отказ VK по самому запросу (apiCode).
 */
export class VkError extends Error {
  constructor(public code: VkErrorCode, public apiCode: number | null = null, public detail = '') {
    super(code === 'API' ? `VK_API: ${apiCode} ${detail}` : `VK_${code}`);
  }
}

interface Runtime {
  /** Не раньше этого момента токену можно слать следующий запрос (лимит частоты). */
  nextAt: number;
  /** Пауза после «слишком много запросов в секунду». */
  pausedUntil: number;
  rateHits: number;
  requests: number;
  lastUsedAt: number | null;
  /** Когда этим токеном фактически ушёл последний запрос. */
  sentAt: number;
  /** Методы, которые этим токеном пока не зовём: метод → до какого времени и по какому коду VK. */
  holds: Map<string, { until: number; code: number }>;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export class VkPool {
  private rt = new Map<string, Runtime>();
  private cache: { at: number; list: VkTokenRecord[] } | null = null;

  constructor(
    private repo: VkTokenRepo,
    private cfg: { apiUrl: string; timeoutMs: number; minIntervalMs: number },
    private log: (msg: string) => void,
  ) {}

  /** Таблицу токенов изменили: список перечитается при следующем запросе. */
  invalidate() {
    this.cache = null;
  }

  /** Токен удалён или его значение заменено: паузы и исключённые методы относились к прежнему. */
  forget(id: string) {
    this.rt.delete(id);
    this.cache = null;
  }

  /** Есть ли токены, годные для работы: по этому страницы решают, показывать ли возможности, которым нужен VK. */
  async available(): Promise<boolean> {
    return (await this.tokens()).length > 0;
  }

  /** Использование токена с запуска сервера — для таблицы администратора. */
  usage(id: string): VkTokenUsage {
    const r = this.rt.get(id);
    const now = Date.now();
    if (!r) return { requests: 0, lastUsedAt: null, pausedUntil: null, holds: [] };
    for (const [m, h] of r.holds) if (h.until <= now) r.holds.delete(m);
    return {
      requests: r.requests,
      lastUsedAt: r.lastUsedAt ? new Date(r.lastUsedAt).toISOString() : null,
      pausedUntil: r.pausedUntil > now ? new Date(r.pausedUntil).toISOString() : null,
      holds: [...r.holds].map(([method, h]) => ({ method, until: new Date(h.until).toISOString(), code: h.code })),
    };
  }

  /** Занять у токена слот частоты и дождаться его: для запроса мимо call() (проверка токена администратором). */
  async slot(id: string, signal?: AbortSignal): Promise<void> {
    const r = this.runtime(id);
    const at = Math.max(r.nextAt, Date.now());
    this.use(r, at);
    await this.until(r, at, signal);
  }

  /**
   * Вызов метода API VK токеном из пула. Ответ — поле response и id токена, которым он получен.
   * Ошибки — VkError. params — параметры метода (строки); access_token и v добавляет пул.
   */
  async call(method: string, params: Record<string, string> = {}, opts: { signal?: AbortSignal; maxWaitMs?: number } = {}): Promise<{ response: unknown; tokenId: string }> {
    const deadline = Date.now() + (opts.maxWaitMs ?? MAX_WAIT_MS);
    let last: VkError | null = null;
    let netFails = 0;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const now = Date.now();
      const usable = (await this.tokens()).filter((t) => {
        const hold = this.runtime(t.id).holds.get(method);
        return !hold || hold.until <= now;
      });
      if (!usable.length) {
        // Отказ по самому запросу от последнего токена важнее, чем «токенов не осталось».
        if (!last) alert('vk:no-tokens', 'API VK: в пуле нет ни одного годного токена — запросы к VK не выполняются');
        throw last ?? new VkError('NO_TOKENS');
      }

      // Токен с самым ранним свободным моментом; при равенстве — тот, которым пользовались меньше.
      const free = (t: VkTokenRecord) => {
        const r = this.runtime(t.id);
        return Math.max(r.nextAt, r.pausedUntil, now);
      };
      const token = usable.reduce((a, b) => (free(b) < free(a) || (free(b) === free(a) && this.runtime(b.id).requests < this.runtime(a.id).requests) ? b : a));
      const at = free(token);
      if (at + this.cfg.timeoutMs > deadline && at > now) throw last ?? new VkError('BUSY');

      const r = this.runtime(token.id);
      this.use(r, at);
      await this.until(r, at, opts.signal);
      // Пока запрос ждал своей очереди, токен мог получить паузу (код 6 на запрос, ушедший раньше): слот занят
      // наперёд, но слать этим токеном сейчас — снова код 6 и удвоенная пауза. Выбор токена — заново.
      if (r.pausedUntil > Date.now()) {
        r.requests--;
        attempt--;
        if (Date.now() + this.cfg.timeoutMs > deadline) throw last ?? new VkError('BUSY');
        continue;
      }

      const a = await vkRequest(this.cfg, method, params, token.token, opts.signal);
      if (a.ok) {
        r.rateHits = 0;
        return { response: a.response, tokenId: token.id };
      }

      if (a.code === null) {
        // Ответа VK нет: дело не в токене. Один повтор — и ошибка вызывающему.
        last = new VkError(a.error === 'TIMEOUT' ? 'TIMEOUT' : a.error === 'NET' ? 'NET' : 'PARSE', null, a.error);
        if (++netFails > 1) throw last;
        await sleep(500, opts.signal);
        continue;
      }

      const kind = vkErrorKind(a.code);
      last = new VkError('API', a.code, a.error);
      if (kind === 'request') throw last;
      if (kind === 'rate') {
        r.rateHits++;
        r.pausedUntil = Date.now() + Math.min(RATE_PAUSE_MAX_MS, RATE_PAUSE_MS * 2 ** (r.rateHits - 1));
        this.log(`vk: токен ${token.id} — слишком много запросов в секунду (код 6), пауза ${Math.round((r.pausedUntil - Date.now()) / 1000)} с`);
      } else if (kind === 'flood' || kind === 'limit') {
        const ms = kind === 'limit' ? LIMIT_HOLD_MS : FLOOD_HOLD_MS;
        r.holds.set(method, { until: Date.now() + ms, code: a.code });
        this.log(`vk: токен ${token.id} — ${kind === 'limit' ? 'лимит метода' : 'флуд-контроль'} ${method} (код ${a.code}), метод исключён на ${Math.round(ms / 60_000)} мин`);
      } else if (kind === 'vk') {
        await sleep(1000, opts.signal);
      } else {
        await this.retire(token, a.code, a.error);
      }
    }
    throw last ?? new VkError('BUSY');
  }

  /** Токен выведен из работы ответом VK: состояние — в таблицу, администратору — сообщение. */
  private async retire(token: VkTokenRecord, code: number, error: string) {
    const check = checkOfError(code, error);
    const what = check.state === 'captcha' ? 'VK требует капчу' : check.state === 'validation' ? 'VK требует валидацию пользователя' : 'токен не действует';
    this.log(`vk: токен ${token.id} выведен из работы: ${what} (код ${code})`);
    alert('vk:token-out', `API VK: токен ${token.id} выведен из работы: ${what} (код ${code})`);
    // В кэше — сразу, чтобы следующий запрос его не взял, даже если запись в базу не удалась.
    if (this.cache) this.cache.list = this.cache.list.filter((t) => t.id !== token.id);
    try {
      await this.repo.setCheck(token.id, token.token, check);
    } catch (e) {
      this.log(`vk: не удалось записать состояние токена ${token.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Токены, которые можно брать в работу. */
  private async tokens(): Promise<VkTokenRecord[]> {
    if (!this.cache || Date.now() - this.cache.at > LIST_TTL_MS) {
      const all = await this.repo.list();
      // Счётчики токенов, которых больше нет, не копятся.
      const ids = new Set(all.map((t) => t.id));
      for (const id of this.rt.keys()) if (!ids.has(id)) this.rt.delete(id);
      this.cache = { at: Date.now(), list: all.filter((t) => t.enabled && !(t.checkState && OUT.has(t.checkState))) };
    }
    return this.cache.list;
  }

  private runtime(id: string): Runtime {
    let r = this.rt.get(id);
    if (!r) {
      r = { nextAt: 0, pausedUntil: 0, rateHits: 0, requests: 0, lastUsedAt: null, sentAt: 0, holds: new Map() };
      this.rt.set(id, r);
    }
    return r;
  }

  /**
   * Дождаться своего момента at и отметить отправку. Таймер срабатывает неточно, поэтому интервал сверяется ещё
   * раз с фактическим временем прошлой отправки: VK считает частоту по приходу запросов, а не по нашему расписанию.
   */
  private async until(r: Runtime, at: number, signal?: AbortSignal) {
    if (at > Date.now()) await sleep(at - Date.now(), signal);
    const early = r.sentAt + this.cfg.minIntervalMs - Date.now();
    if (early > 0) await sleep(early, signal);
    r.sentAt = Date.now();
  }

  /** Запрос этим токеном уйдёт в момент at: следующий — не раньше чем через интервал. */
  private use(r: Runtime, at: number) {
    r.nextAt = at + this.cfg.minIntervalMs;
    r.requests++;
    r.lastUsedAt = at;
  }
}
