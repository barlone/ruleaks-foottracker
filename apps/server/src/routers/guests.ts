import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { GUEST_MAX, GuestCode, GuestDays, GuestKind, GuestLink, ShareTargetInput, parseShareTarget } from '@ft/shared';
import { can } from '../authz.ts';
import { config } from '../config.ts';
import { GUEST_SESSION_MS, guestAccess, guestObject, guestSid, guestsEnabled } from '../guest/access.ts';
import { verifyGuestLink } from '../guest/link.ts';
import { publicPdf } from '../public/pdf.ts';
import { newPublicToken } from '../public/token.ts';
import { guestPage } from '../public/view.ts';
import { activeProcedure, authedProcedure, publicProcedure, router, type Ctx } from '../trpc.ts';
import { pageSlots, pdfSlots } from './publicLink.ts';

// Гостевой доступ (ARCHITECTURE.md §9.0.1). guests — для владельца объекта: кому открыто, выдать, отозвать.
// guest — для самого гостя, без учётной записи: открыть по ссылке от бота, прочитать, скачать PDF.

const Target = z.object({ kind: GuestKind, id: z.string().min(1).max(64) });
type Target = z.infer<typeof Target>;

/** Гостями распоряжается только владелец; чужой недоступный объект неотличим от несуществующего. */
async function owned(ctx: Ctx, { kind, id }: Target) {
  const { deps } = ctx;
  const uid = ctx.user!.id;
  const obj = kind === 'dossier' ? (await deps.dossiers.heads([id], { noCovers: true }))[0]
    : kind === 'list' ? await deps.lists.head(id) : await deps.investigations.get(id);
  if (!obj || !can(uid, 'read', obj)) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
  if (!can(uid, 'manage', obj)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
  return obj;
}

/** Личный объект становится общим — как при обычной выдаче доступа (setShares): в личном список доступа не действует. */
async function publish({ deps }: Ctx, { kind, id }: Target) {
  const repo = kind === 'dossier' ? deps.dossiers : kind === 'list' ? deps.lists : deps.investigations;
  const obj = await repo.get(id);
  if (obj?.visibility === 'private') await repo.update(id, obj.version, { visibility: 'shared' });
}

export const guestsRouter = router({
  /** bot — имя бота для ссылок; null — гостевого доступа на этом сайте нет. */
  list: authedProcedure.input(Target).query(async ({ ctx, input }) => {
    await owned(ctx, input);
    if (!guestsEnabled()) return { bot: null, guests: [] };
    return { bot: config.botUsername, guests: await ctx.deps.guests.list(input.kind, input.id) };
  }),

  /** Открыть доступ по Telegram ID; уже открытый — продлить (срок считается заново, ссылка прежняя). */
  grant: activeProcedure.input(Target.extend({ target: ShareTargetInput, days: GuestDays })).mutation(async ({ ctx, input }) => {
    const obj = await owned(ctx, input);
    if (!guestsEnabled()) throw new TRPCError({ code: 'NOT_FOUND', message: 'GUEST_OFF' });
    const target = parseShareTarget(input.target);
    if (target?.kind !== 'tgId') throw new TRPCError({ code: 'BAD_REQUEST', message: 'GUEST_BAD_ID' });
    if (target.tgId === ctx.user.tgId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'SELF_SHARE' });
    const have = await ctx.deps.guests.list(input.kind, input.id);
    if (have.length >= GUEST_MAX && !have.some((g) => g.tgId === target.tgId)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'GUEST_LIMIT' });
    if (obj.visibility === 'private') await publish(ctx, input);
    return ctx.deps.guests.grant({ kind: input.kind, objectId: input.id, tgId: target.tgId, code: newPublicToken(), days: input.days }, ctx.user.id);
  }),

  /** Отзыв действует сразу и работает без действующего доступа к сайту. */
  revoke: authedProcedure.input(Target.extend({ guestId: z.string().min(1).max(64) })).mutation(async ({ ctx, input }) => {
    await owned(ctx, input);
    await ctx.deps.guests.revoke(input.kind, input.id, input.guestId);
    return true;
  }),
});

const ByCode = z.object({ code: GuestCode });

async function load(ctx: Ctx, code: string) {
  // Нет сеанса, доступ отозван или истёк — ответ один: о чужих кодах страница ничего не сообщает, ответит бот.
  const access = await guestAccess(ctx.deps, ctx.req, code);
  if (!access) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'GUEST_SESSION' });
  const found = await guestObject(ctx.deps, access);
  if (!found) throw new TRPCError({ code: 'NOT_FOUND', message: 'GUEST_CLOSED' });
  return { access, found };
}

export const guestRouter = router({
  /** Одноразовая ссылка от бота → сеанс гостя в этом браузере. */
  open: publicProcedure.input(GuestLink).mutation(async ({ ctx, input }) => {
    if (!guestsEnabled()) throw new TRPCError({ code: 'NOT_FOUND', message: 'GUEST_OFF' });
    const v = await verifyGuestLink(ctx.deps.authGuard, config.loginSecret, input, config.loginLinkTtlMs);
    if (!v.ok) throw new TRPCError({ code: 'UNAUTHORIZED', message: `GUEST_${v.code}` });
    const access = await ctx.deps.guests.byCode(input.code, input.tg);
    if (!access) throw new TRPCError({ code: 'NOT_FOUND', message: 'GUEST_CLOSED' });
    const name = [input.name, input.nick && `@${input.nick}`].filter(Boolean).join(' ') || null;
    const sid = await ctx.deps.guests.openSession(guestSid(ctx.req), access.id, name, GUEST_SESSION_MS);
    ctx.res.setCookie(config.guestCookie, sid, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.secureCookie, signed: true, maxAge: GUEST_SESSION_MS / 1000 });
    return true;
  }),

  get: publicProcedure.input(ByCode).query(({ ctx, input }) =>
    pageSlots.run(ctx.req.ip, async () => {
      const { access, found } = await load(ctx, input.code);
      await ctx.deps.guests.opened(access.id);
      return guestPage(ctx.deps, found, input.code);
    })),

  /** PDF — как у публичной страницы, но с Telegram ID гостя на каждом листе: видно, чья это копия. */
  exportPdf: publicProcedure.input(ByCode).mutation(({ ctx, input }) =>
    pdfSlots.run(ctx.req.ip, async () => {
      const { access, found } = await load(ctx, input.code);
      return publicPdf(ctx.deps, found, `Telegram ID ${access.tgId}`);
    })),
});
