import type { FunstatUserCounts } from '@ft/shared';
import { TtlCache } from '../ttl-cache.ts';
import { FunstatError, type FunstatPool } from './pool.ts';

// Сколько сообщений пользователя Telegram и групп с ними знает FunStat. Оба метода бесплатные, ответ — просто число.
// Ответ держится в памяти час (удачный: ошибка не запоминается); одновременные запросы об одном пользователе — один запрос.

const TTL_MS = 60 * 60_000;

function count(body: unknown): number {
  if (typeof body !== 'number' || !Number.isSafeInteger(body) || body < 0) throw new FunstatError('PARSE');
  return body;
}

/** Только число сообщений, без памяти: для сравнения по списку (search/listFill.ts). Отказы — FunstatError. */
export async function messagesCount(pool: FunstatPool, tgid: string): Promise<number> {
  return count((await pool.get(`/api/v1/users/${tgid}/messages_count`)).body);
}

/** null — в пуле нет годных токенов. Отказы FunStat — FunstatError. */
export function userCounts(ttlMs = TTL_MS, now = Date.now) {
  const cache = new TtlCache<FunstatUserCounts>(ttlMs, 4096, now);
  const running = new Map<string, Promise<FunstatUserCounts>>();

  async function load(pool: FunstatPool, tgid: string): Promise<FunstatUserCounts> {
    const [messages, groups] = await Promise.all([
      pool.get(`/api/v1/users/${tgid}/messages_count`),
      // Только группы с сообщениями пользователя — как считает их и наш поиск.
      pool.get(`/api/v1/users/${tgid}/groups_count`, { onlyMsg: true }),
    ]);
    const counts = { messages: count(messages.body), groups: count(groups.body) };
    cache.set(tgid, counts);
    return counts;
  }

  return async (pool: FunstatPool, tgid: string): Promise<FunstatUserCounts | null> => {
    const known = cache.get(tgid);
    if (known) return known;
    if (!running.has(tgid) && !(await pool.available())) return null;
    let p = running.get(tgid);
    if (!p) {
      p = load(pool, tgid).finally(() => running.delete(tgid));
      running.set(tgid, p);
    }
    return p;
  };
}
