import { TtlCache } from './ttl-cache.ts';
import type { Deps } from './ports.ts';

// Подробная диагностика в журнал — только для пользователей, которым её включил администратор (раздел «Система»,
// admin.setDiag): ключ diag в users.settings, там же, где тема и язык. Самому пользователю ключ не доступен
// (UserSettingsPatch его не принимает).
//
// Что пишется при включённой диагностике (строки с префиксом «diag <id пользователя>»):
//   — каждая процедура tRPC пользователя: имя, время, исход (trpc.ts) — без входных данных;
//   — ежеминутный отчёт поиска списком о затратах времени (search/listSearch.ts);
//   — поиск людей VK: какие уточнения заданы и сколько нашлось (routers/vk.ts).
// В строках нет искомых значений и содержимого ответов — только имена, счётчики и время.

/** Как долго верить прочитанному признаку: фоновые задания спрашивают его на каждом шаге. */
const TTL_MS = 30_000;
const cache = new TtlCache<boolean>(TTL_MS);
setInterval(() => cache.sweep(), TTL_MS).unref();

/** Включена ли диагностика у пользователя — для фоновой работы (в запросе tRPC признак уже есть в ctx.user.settings). */
export async function diagOn(deps: Deps, userId: string): Promise<boolean> {
  const hit = cache.get(userId);
  if (hit !== undefined) return hit;
  let on = false;
  try {
    on = (await deps.users.get(userId))?.settings.diag === true;
  } catch {
    // База недоступна — диагностики нет; основной работе это не мешает.
  }
  cache.set(userId, on);
  return on;
}

/** Администратор переключил признак: следующий шаг фонового задания прочитает его заново. */
export function forgetDiag(userId: string) {
  cache.delete(userId);
}

export function diagLog(userId: string, msg: string) {
  console.log(`diag ${userId} | ${msg}`);
}
