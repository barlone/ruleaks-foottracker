import { TRACKINGS_MAX, type TgTracking, type TgTrackingChange, type User } from '@ft/shared';
import type { Deps } from '../ports.ts';

// Проверка отслеживаний (/tgcmnts/v1/trackings.check) — единственное место, где она вызывается: страница
// «Отслеживания» (routers/trackings.ts) и фоновая проверка (watch.ts). Сайт помнит сам две вещи, обе в users.settings:
//   trackedAttrs — непросмотренные изменения имени / ника / телефона: шлюз сообщает о них один раз;
//   trackedKnown — о каких изменениях пользователь уже знает: видел на странице или получил сообщение бота.

export type TrackingsDeps = Pick<Deps, 'users' | 'gateway'>;

/** Новое для пользователя: в скольких отслеживаниях и по скольким из них — каждый вид изменений. */
export interface FreshCounts { users: number; comments: number; likes: number; attrs: number }

/** Настройки пишутся целиком по ключу, поэтому изменения одного пользователя идут по очереди. */
const turns = new Map<string, Promise<unknown>>();
function turn<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const next = (turns.get(userId) ?? Promise.resolve()).then(fn);
  const tail = next.catch(() => {});
  turns.set(userId, tail);
  void tail.then(() => {
    if (turns.get(userId) === tail) turns.delete(userId);
  });
  return next;
}

/**
 * Полученные от шлюза изменения имени / ника / телефона, которые не удалось записать (сбой базы): второй раз шлюз о
 * них не сообщит, поэтому они ждут здесь следующей проверки. Пользователь → Telegram ID → время.
 */
const unsaved = new Map<string, Record<string, string>>();

async function save(deps: TrackingsDeps, userId: string, key: 'trackedAttrs' | 'trackedKnown', value: Record<string, string>) {
  const empty = !Object.keys(value).length;
  await deps.users.updateSettings(userId, empty ? {} : { [key]: value }, empty ? [key] : []);
}

/** Изменение имени / ника / телефона просмотрено или отслеживания больше нет. */
export function forgetAttrs(deps: TrackingsDeps, userId: string, tgid: string): Promise<void> {
  return turn(userId, async () => {
    const waiting = unsaved.get(userId);
    if (waiting) delete waiting[tgid];
    const { [tgid]: had, ...rest } = (await deps.users.get(userId))?.settings.trackedAttrs ?? {};
    if (had !== undefined) await save(deps, userId, 'trackedAttrs', rest);
  });
}

/**
 * Отслеживания, удалённые другим клиентом: их изменения шлюз больше не вернёт, а записи о них висели бы вечно.
 * before — записи, сделанные до запроса списка: появившаяся позже может быть о только что добавленном отслеживании.
 */
export async function dropGone(deps: TrackingsDeps, userId: string, before: Record<string, string>, tracked: ReadonlySet<string>): Promise<void> {
  const gone = Object.keys(before).filter((id) => !tracked.has(id));
  if (!gone.length) return;
  await turn(userId, async () => {
    const attrs = (await deps.users.get(userId))?.settings.trackedAttrs ?? {};
    const rest = Object.fromEntries(Object.entries(attrs).filter(([id, at]) => !gone.includes(id) || before[id] !== at));
    if (Object.keys(rest).length !== Object.keys(attrs).length) await save(deps, userId, 'trackedAttrs', rest);
  });
}

const KINDS = ['comments', 'likes', 'attrs'] as const;
type Kind = (typeof KINDS)[number];

/** По какой момент данные просмотрены: сдвинулся — прежнее изменение просмотрено, и это уже другое. */
const pointOf = (x: TgTracking, kind: Kind) => (kind === 'comments' ? x.commentsAt : kind === 'likes' ? x.likesAt : '');

/**
 * Непросмотренные изменения. onFresh вызывается, если среди них есть такие, о которых пользователь ещё не знает, и до
 * записи trackedKnown: не удалось сообщить (исключение) — сообщит следующая проверка. Новые комментарии того, чьи
 * прежние ещё не просмотрены, новостью не считаются — иначе активный пользователь давал бы сообщение каждый раз.
 */
export function checkTrackings(
  deps: TrackingsDeps, userId: string, token: string, onFresh?: (fresh: FreshCounts, user: Omit<User, 'access'>) => Promise<void>,
): Promise<TgTrackingChange[]> {
  return turn(userId, async () => {
    // Сначала — база: недоступна — шлюз не спрашивается и изменение остаётся у него.
    const user = await deps.users.get(userId);
    const reported = await deps.gateway.trackingChanges(token);
    if (!user) return reported;

    let attrs = user.settings.trackedAttrs;
    const fresh = { ...unsaved.get(userId), ...Object.fromEntries(reported.flatMap((c) => (c.attrs ? [[c.tgid, c.attrs]] : []))) };
    if (Object.keys(fresh).length) {
      unsaved.set(userId, fresh);
      attrs = { ...attrs, ...fresh };
      // Отслеживание могли удалить другим клиентом — записи о таких не копятся бесконечно.
      if (Object.keys(attrs).length > TRACKINGS_MAX) {
        const tracked = new Set((await deps.gateway.trackings(token)).map((x) => x.tgid));
        attrs = Object.fromEntries(Object.entries(attrs).filter(([tgid]) => tracked.has(tgid)));
      }
      await save(deps, userId, 'trackedAttrs', attrs);
      unsaved.delete(userId);
    }
    const seen = new Set(reported.map((c) => c.tgid));
    const changes: TgTrackingChange[] = [
      ...reported.map((c) => ({ ...c, attrs: attrs[c.tgid] ?? null })),
      ...Object.entries(attrs).filter(([tgid]) => !seen.has(tgid)).map(([tgid, at]) => ({ tgid, comments: null, likes: null, attrs: at })),
    ];
    await noteKnown(deps, user, token, changes, onFresh);
    return changes;
  });
}

/** Запись trackedKnown: «ID:вид» → «время изменения|по какой момент просмотрено». */
async function noteKnown(
  deps: TrackingsDeps, user: Omit<User, 'access'>, token: string, changes: TgTrackingChange[],
  onFresh?: (fresh: FreshCounts, user: Omit<User, 'access'>) => Promise<void>,
) {
  const known = user.settings.trackedKnown;
  const now = changes.flatMap((c) => KINDS.flatMap((kind) => (c[kind] ? [{ tgid: c.tgid, kind, at: c[kind], key: `${c.tgid}:${kind}` }] : [])));
  const split = (key: string) => known[key]?.split('|') ?? [];
  const moved = now.some((x) => split(x.key)[0] !== x.at);
  // Ничего не прибавилось: список отслеживаний не нужен, только убрать просмотренное.
  if (!moved && now.length === Object.keys(known).length) return;
  const list = new Map((moved ? await deps.gateway.trackings(token) : []).map((x) => [x.tgid, x]));

  const next: Record<string, string> = {};
  const fresh: Record<Kind, number> = { comments: 0, likes: 0, attrs: 0 };
  const users = new Set<string>();
  for (const { tgid, kind, at, key } of now) {
    const [knownAt, knownPoint] = split(key);
    if (knownAt === at) {
      next[key] = known[key]!;
      continue;
    }
    const x = list.get(tgid);
    // Отслеживание уже удалили — сообщать не о чем.
    if (!x) continue;
    const point = pointOf(x, kind);
    next[key] = `${at}|${point}`;
    if (x.frozen || (kind !== 'attrs' && knownPoint === point)) continue;
    fresh[kind]++;
    users.add(tgid);
  }
  if (users.size) await onFresh?.({ users: users.size, ...fresh }, user);
  await save(deps, user.id, 'trackedKnown', next);
}
