import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { attrValueKey, TRACKINGS_MAX, TrackedTgId } from '@ft/shared';
import { GatewayError, type DossierAttr } from '../ports.ts';
import { activeProcedure, authedProcedure, router, type Ctx } from '../trpc.ts';

// «Отслеживания» — /tgcmnts/v1/trackings.* шлюза. Список хранит шлюз (он свой у каждого токена API), на сайте
// копии нет. Единственное, что сайт помнит сам, — непросмотренные изменения имени / ника / телефона: шлюз сообщает
// о них один раз, и без этого они пропадали бы вместе с закрытой страницей (users.settings.trackedAttrs).

const Target = z.object({ tgid: TrackedTgId });

async function token(ctx: Ctx): Promise<string> {
  const t = await ctx.deps.bot.getApiToken(ctx.user!.tgId);
  if (!t) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_API_TOKEN' });
  return t;
}

/** Вызов шлюза; его отказ — не ошибка сервера: текст уходит пользователю. */
async function call<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    if (e.code === '2' && /too many trackings/i.test(e.message)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'TRACKINGS_LIMIT' });
    throw new TRPCError({ code: 'BAD_GATEWAY', message: e.message });
  }
}

/** trackedAttrs пишется целиком, поэтому изменения одного пользователя идут по очереди. */
const turns = new Map<string, Promise<unknown>>();
function attrsTurn<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const next = (turns.get(userId) ?? Promise.resolve()).then(fn);
  const tail = next.catch(() => {});
  turns.set(userId, tail);
  void tail.then(() => {
    if (turns.get(userId) === tail) turns.delete(userId);
  });
  return next;
}

async function attrsOf(ctx: Ctx): Promise<Record<string, string>> {
  return (await ctx.deps.users.get(ctx.user!.id))?.settings.trackedAttrs ?? {};
}

async function saveAttrs(ctx: Ctx, attrs: Record<string, string>) {
  const empty = !Object.keys(attrs).length;
  await ctx.deps.users.updateSettings(ctx.user!.id, empty ? {} : { trackedAttrs: attrs }, empty ? ['trackedAttrs'] : []);
}

function forgetAttrs(ctx: Ctx, tgid: string): Promise<void> {
  return attrsTurn(ctx.user!.id, async () => {
    const { [tgid]: had, ...rest } = await attrsOf(ctx);
    if (had !== undefined) await saveAttrs(ctx, rest);
  });
}

export const trackingsRouter = router({
  /** Отслеживания и доступные пользователю досье, где этот Telegram ID записан атрибутом. */
  list: authedProcedure.query(async ({ ctx }) => {
    const list = await call(ctx.deps.gateway.trackings(await token(ctx)));
    const found = new Map<string, Map<string, DossierAttr['dossier']>>();
    for (const { value, dossier } of list.length ? await ctx.deps.dossiers.attrs(ctx.user.id, 'tgids') : []) {
      const id = attrValueKey('tgids', value);
      const of = found.get(id) ?? new Map();
      found.set(id, of.set(dossier.id, dossier));
    }
    return list.map((x) => ({ ...x, dossiers: [...(found.get(x.tgid)?.values() ?? [])] }));
  }),

  /** Отслеживаемые, у которых есть непросмотренные изменения. */
  check: authedProcedure.query(async ({ ctx }) => {
    const tok = await token(ctx);
    return attrsTurn(ctx.user.id, async () => {
      const changes = await call(ctx.deps.gateway.trackingChanges(tok));
      const known = await attrsOf(ctx);
      const fresh = changes.filter((c) => c.attrs);
      let attrs = known;
      if (fresh.length) {
        attrs = { ...known, ...Object.fromEntries(fresh.map((c) => [c.tgid, c.attrs!])) };
        // Отслеживание могли удалить другим клиентом — записи о таких не копятся бесконечно.
        if (Object.keys(attrs).length > TRACKINGS_MAX) attrs = Object.fromEntries(fresh.map((c) => [c.tgid, c.attrs!]));
        await saveAttrs(ctx, attrs);
      }
      const seen = new Set(changes.map((c) => c.tgid));
      return [
        ...changes.map((c) => ({ ...c, attrs: attrs[c.tgid] ?? null })),
        ...Object.entries(attrs).filter(([tgid]) => !seen.has(tgid)).map(([tgid, at]) => ({ tgid, comments: null, likes: null, attrs: at })),
      ];
    });
  }),

  add: activeProcedure.input(Target).mutation(async ({ ctx, input }) => {
    const tok = await token(ctx);
    // Повторный trackings.add сбросил бы уведомление шлюза, заданное другим клиентом, — уже отслеживаемого не трогаем.
    const had = (await call(ctx.deps.gateway.trackings(tok))).find((x) => x.tgid === input.tgid);
    if (had && !had.frozen) return;
    if (had) await call(ctx.deps.gateway.trackingFreeze(tok, input.tgid, false));
    else await call(ctx.deps.gateway.trackingAdd(tok, input.tgid));
    await forgetAttrs(ctx, input.tgid);
  }),

  /** Приостановить или возобновить — с момента вызова: что было за время паузы, не сообщается. */
  freeze: activeProcedure.input(Target.extend({ frozen: z.boolean() })).mutation(async ({ ctx, input }) => {
    await call(ctx.deps.gateway.trackingFreeze(await token(ctx), input.tgid, input.frozen));
  }),

  remove: authedProcedure.input(Target).mutation(async ({ ctx, input }) => {
    await call(ctx.deps.gateway.trackingDelete(await token(ctx), input.tgid));
    await forgetAttrs(ctx, input.tgid);
  }),

  /** Изменение имени / ника / телефона просмотрено: метода, который его «забирает», у шлюза нет. */
  seenAttrs: authedProcedure.input(Target).mutation(({ ctx, input }) => forgetAttrs(ctx, input.tgid)),
});
