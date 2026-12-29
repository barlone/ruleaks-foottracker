import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { PublicToken } from '@ft/shared';
import { Slots } from '../limits.ts';
import { publicPdf } from '../public/pdf.ts';
import { findPublic, publicPage } from '../public/view.ts';
import { publicProcedure, router, type Ctx } from '../trpc.ts';

// Публичные страницы: без сессии, доступ — по токену ссылки (public/view.ts). Запросы анонимные, поэтому счёт мест —
// по адресу клиента, а отчёт PDF во всём процессе строится один: очередь вёрстки общая с пользователями сайта.

// Места общие со страницами гостей (routers/guests.ts).
export const pageSlots = new Slots(24, 8);
export const pdfSlots = new Slots(1, 1);

async function load(ctx: Ctx, token: string) {
  const found = await findPublic(ctx.deps, token);
  if (!found) throw new TRPCError({ code: 'NOT_FOUND', message: 'PUBLIC_LINK_GONE' });
  return found;
}

export const publicLinkRouter = router({
  get: publicProcedure.input(z.object({ token: PublicToken })).query(({ ctx, input }) =>
    pageSlots.run(ctx.req.ip, async () => publicPage(ctx.deps, await load(ctx, input.token), input.token))),

  /** PDF-отчёт (base64) — без настроек: с картинками и источниками, без пароля. Мутация — чтобы файл не осел в кэшах. */
  exportPdf: publicProcedure.input(z.object({ token: PublicToken })).mutation(({ ctx, input }) =>
    pdfSlots.run(ctx.req.ip, async () => publicPdf(ctx.deps, await load(ctx, input.token)))),
});
