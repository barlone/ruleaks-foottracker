import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { attrValueKey, TrackedTgId } from '@ft/shared';
import { GatewayError, type DossierAttr } from '../ports.ts';
import { activeProcedure, authedProcedure, router, type Ctx } from '../trpc.ts';
import { checkTrackings, dropGone, forgetAttrs } from '../trackings/changes.ts';
import { pageChecked } from '../trackings/watch.ts';

// «Отслеживания» — /tgcmnts/v1/trackings.* шлюза. Список хранит шлюз (он свой у каждого токена API), на сайте
// копии нет; что сайт помнит сам, — trackings/changes.ts.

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

export const trackingsRouter = router({
  /** Отслеживания и доступные пользователю досье, где этот Telegram ID записан атрибутом. */
  list: authedProcedure.query(async ({ ctx }) => {
    const attrs = (await ctx.deps.users.get(ctx.user.id))?.settings.trackedAttrs ?? {};
    const list = await call(ctx.deps.gateway.trackings(await token(ctx)));
    await dropGone(ctx.deps, ctx.user.id, attrs, new Set(list.map((x) => x.tgid)));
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
    // Раздел открыт: фоновая проверка с уведомлением бота (trackings/watch.ts) этого пользователя пропускает.
    pageChecked(ctx.user.id);
    return call(checkTrackings(ctx.deps, ctx.user.id, tok));
  }),

  add: activeProcedure.input(Target).mutation(async ({ ctx, input }) => {
    const tok = await token(ctx);
    // Повторный trackings.add сбросил бы уведомление шлюза, заданное другим клиентом, — уже отслеживаемого не трогаем.
    const had = (await call(ctx.deps.gateway.trackings(tok))).find((x) => x.tgid === input.tgid);
    if (had && !had.frozen) return;
    if (had) await call(ctx.deps.gateway.trackingFreeze(tok, input.tgid, false));
    else await call(ctx.deps.gateway.trackingAdd(tok, input.tgid));
    await forgetAttrs(ctx.deps, ctx.user.id, input.tgid);
  }),

  /** Приостановить или возобновить — с момента вызова: что было за время паузы, не сообщается. */
  freeze: activeProcedure.input(Target.extend({ frozen: z.boolean() })).mutation(async ({ ctx, input }) => {
    await call(ctx.deps.gateway.trackingFreeze(await token(ctx), input.tgid, input.frozen));
  }),

  remove: authedProcedure.input(Target).mutation(async ({ ctx, input }) => {
    await call(ctx.deps.gateway.trackingDelete(await token(ctx), input.tgid));
    await forgetAttrs(ctx.deps, ctx.user.id, input.tgid);
  }),

  /** Изменение имени / ника / телефона просмотрено: метода, который его «забирает», у шлюза нет. */
  seenAttrs: authedProcedure.input(Target).mutation(({ ctx, input }) => forgetAttrs(ctx.deps, ctx.user.id, input.tgid)),
});
