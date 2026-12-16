import type { TgNamedUser, TgNamesResult, TgNamesSource } from '@ft/shared';
import { FunstatError, type FunstatPool } from '../funstat/pool.ts';
import { GatewayError, type SearchGateway, type TgNameMatch } from '../ports.ts';

// «Пользователи по имени» поиска в Telegram: search_ids.byname шлюза и, если в пуле есть годные токены, name_usage
// FunStat. Источники опрашиваются вместе и сводятся по Telegram ID; отказ одного не отменяет ответ другого.

/**
 * Сколько пользователей просить у FunStat. Запрос один: цена name_usage в описании API не указана, а листать тысячи
 * однофамильцев за счёт владельца токена незачем — страница говорит, что показаны не все.
 */
const FUNSTAT_PAGE = 100;
/** Сколько ждать FunStat вместе с очередью и повторами после 403: ответ шлюза его дожидается. */
const FUNSTAT_MS = 20_000;

interface Found {
  users: (TgNameMatch & { nik?: string; bot?: boolean })[];
  truncated: boolean;
}

/** /api/v1/users/name_usage — UserResultPagedNoCountapi_answer из описания API. */
async function funstatByName(pool: FunstatPool, name: string, timeoutMs: number): Promise<Found> {
  let body: unknown;
  try {
    ({ body } = await pool.get('/api/v1/users/name_usage', { name, page: 1, pageSize: FUNSTAT_PAGE }, { signal: AbortSignal.timeout(timeoutMs), maxWaitMs: timeoutMs }));
  } catch (e) {
    throw (e as Error)?.name === 'TimeoutError' ? new FunstatError('TIMEOUT') : e;
  }
  const a = body as { success?: unknown; data?: { data?: unknown; isLastPage?: unknown } | null } | null;
  if (a?.success !== true) throw new FunstatError('PARSE');
  // data — необязательное поле ответа: никого не нашлось.
  const rows = a.data?.data ?? [];
  if (!Array.isArray(rows)) throw new FunstatError('PARSE');
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const users = rows.map((r: Record<string, unknown> | null) => {
    if (!Number.isSafeInteger(r?.id)) throw new FunstatError('PARSE');
    return {
      id: String(r!.id),
      name: [str(r!.first_name), str(r!.last_name)].filter(Boolean).join(' ') || str(r!.name),
      nik: /^@?(\w{1,64})$/.exec(str(r!.userName))?.[1],
      bot: r!.is_bot === true || undefined,
    };
  });
  const last = a.data?.isLastPage;
  return { users, truncated: typeof last === 'boolean' ? !last : users.length >= FUNSTAT_PAGE };
}

function merge(sources: [TgNamedUser['in'][number], Found | null][]): TgNamedUser[] {
  const byId = new Map<string, TgNamedUser>();
  for (const [source, found] of sources) {
    for (const u of found?.users ?? []) {
      const x = byId.get(u.id) ?? { id: u.id, names: [], in: [] };
      byId.set(u.id, x);
      if (u.name && !x.names.includes(u.name)) x.names.push(u.name);
      if (u.nik) x.nik = u.nik;
      if (u.bot) x.bot = true;
      if (!x.in.includes(source)) x.in.push(source);
    }
  }
  return [...byId.values()];
}

/** Отказ источника — не исключение, а поле результата; прочие ошибки (сбой в коде, база) уходят вызывающему. */
async function settle(p: Promise<Found>): Promise<{ found: Found | null; source: TgNamesSource }> {
  try {
    const found = await p;
    return { found, source: { found: new Set(found.users.map((u) => u.id)).size, ...(found.truncated ? { truncated: true } : {}) } };
  } catch (e) {
    if (e instanceof GatewayError) return { found: null, source: { found: 0, error: e.message } };
    if (!(e instanceof FunstatError)) throw e;
    // Искомое имя в журнал не пишется.
    if (e.code === 'API') console.warn(`funstat: поиск по имени — отказ: ${e.status} ${e.detail}`);
    return { found: null, source: { found: 0, error: `FUNSTAT_${e.code}` } };
  }
}

/** Ответа нет ни от кого — { error }: текст отказа шлюза. */
export async function tgUsersByName(
  deps: { gateway: Pick<SearchGateway, 'tgUsersByName'>; funstat: FunstatPool },
  token: string,
  name: string,
  funstatMs = FUNSTAT_MS,
): Promise<{ result: TgNamesResult } | { error: string }> {
  const [base, funstat] = await Promise.all([
    settle(deps.gateway.tgUsersByName(token, name)),
    deps.funstat.available().then((ok) => (ok ? settle(funstatByName(deps.funstat, name, funstatMs)) : null)),
  ]);
  if (!base.found && !funstat?.found) return { error: base.source.error! };
  return {
    result: {
      job: {
        users: merge([['base', base.found], ['funstat', funstat?.found ?? null]]),
        sources: { base: base.source, funstat: funstat?.source ?? null },
      },
    },
  };
}
