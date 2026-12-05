import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { DossierVisibility, LIST_MAX_COLUMNS, LIST_MAX_ROWS, ListCellEdit, ListColumn, ListRow, ShareRole, type DataList, type Tag } from '@ft/shared';
import { can, roleOf, type Action } from '../authz.ts';
import type { DataListHead } from '../ports.ts';
import { listXlsx } from '../xlsx/listBook.ts';
import { activeProcedure, authedProcedure, router, type Ctx } from '../trpc.ts';
import { TagIds, checkTagIds } from './tags.ts';

// Списки («пакетные операции»): именованные таблицы с типизированными колонками. Доступ — как у досье:
// личный или общий (по списку доступа), публичных нет. Прототип: хранилище в памяти (см. DataListRepo).

/** Список без строк — права и структура; чужой недоступный список — NOT_FOUND. */
async function loadHead(ctx: Ctx, id: string, action: Action): Promise<DataListHead> {
  const l = await ctx.deps.lists.head(id);
  const uid = ctx.user?.id ?? null;
  if (!l || !can(uid, 'read', l)) throw new TRPCError({ code: 'NOT_FOUND' });
  if (!can(uid, action, l)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
  return l;
}

/** Список доступа видит только владелец. */
function present(ctx: Ctx, l: DataList) {
  const role = roleOf(ctx.user?.id ?? null, l) ?? 'viewer';
  return { ...l, shares: role === 'owner' ? l.shares : [], role };
}

const Columns = z.array(ListColumn).max(LIST_MAX_COLUMNS).refine((cols) => new Set(cols.map((c) => c.id)).size === cols.length, 'DUPLICATE_COLUMN');

export const listsRouter = router({
  list: authedProcedure
    .input(z.object({
      scope: z.enum(['all', 'mine', 'shared']),
      title: z.string().max(256).optional(),
      tagIds: z.array(z.string()).max(50).optional(),
    }))
    .query(async ({ ctx, input }) => {
      // Фильтр — теги своего словаря; сравниваются тексты (подходит и такой же тег соавтора).
      const ids = new Set(input.tagIds ?? []);
      const tagTexts = ids.size ? (await ctx.deps.tags.list(ctx.user.id)).filter((t) => ids.has(t.id)).map((t) => t.text) : [];
      return ctx.deps.lists.list(ctx.user.id, input.scope, { title: input.title, tagTexts });
    }),

  get: authedProcedure.input(z.object({ id: z.string() })).query(async ({ ctx, input }) => {
    await loadHead(ctx, input.id, 'read');
    const l = await ctx.deps.lists.get(input.id);
    if (!l) throw new TRPCError({ code: 'NOT_FOUND' });
    return present(ctx, l);
  }),

  create: activeProcedure
    .input(z.object({ title: z.string().trim().min(1).max(256), descriptionMd: z.string().max(100_000).default(''), columns: Columns.default([]) }))
    .mutation(({ ctx, input }) => ctx.deps.lists.create({ ...input, ownerId: ctx.user.id })),

  update: activeProcedure
    .input(z.object({
      id: z.string(),
      version: z.number().int(),
      patch: z.object({ title: z.string().trim().min(1).max(256), descriptionMd: z.string().max(100_000), tagIds: TagIds }).partial(),
    }))
    .mutation(async ({ ctx, input }) => {
      const l = await loadHead(ctx, input.id, 'edit');
      const { tagIds, ...rest } = input.patch;
      let tags: Tag[] | undefined;
      if (tagIds) {
        // Новые теги — только из словаря правящего; его теги берутся из словаря свежими, чужие остаются как были.
        const ids = await checkTagIds(ctx, l.tags, tagIds);
        const mine = new Map((await ctx.deps.tags.list(ctx.user.id)).map((t) => [t.id, t]));
        const had = new Map(l.tags.map((t) => [t.id, t]));
        tags = ids.flatMap((id) => mine.get(id) ?? had.get(id) ?? []);
      }
      return present(ctx, await ctx.deps.lists.update(input.id, input.version, { ...rest, ...(tags ? { tags } : {}) }));
    }),

  /** Структура: колонки целиком, в новом порядке. Значения удалённых колонок пропадают. */
  saveColumns: activeProcedure
    .input(z.object({ id: z.string(), version: z.number().int(), columns: Columns }))
    .mutation(async ({ ctx, input }) => {
      await loadHead(ctx, input.id, 'edit');
      return present(ctx, await ctx.deps.lists.saveColumns(input.id, input.version, input.columns));
    }),

  /** Новые строки (id даёт браузер); at — позиция первой, без неё — в конец. */
  addRows: activeProcedure
    .input(z.object({ id: z.string(), rows: z.array(ListRow).min(1).max(5000), at: z.number().int().min(0).optional() }))
    .mutation(async ({ ctx, input }) => {
      const l = await loadHead(ctx, input.id, 'edit');
      if (l.rowCount + input.rows.length > LIST_MAX_ROWS) throw new TRPCError({ code: 'BAD_REQUEST', message: 'LIST_ROWS_LIMIT' });
      return ctx.deps.lists.addRows(input.id, input.rows, input.at);
    }),

  setCells: activeProcedure
    .input(z.object({ id: z.string(), cells: z.array(ListCellEdit).min(1).max(50_000) }))
    .mutation(async ({ ctx, input }) => {
      await loadHead(ctx, input.id, 'edit');
      return ctx.deps.lists.setCells(input.id, input.cells);
    }),

  removeRows: activeProcedure
    .input(z.object({ id: z.string(), rowIds: z.array(z.string()).min(1).max(LIST_MAX_ROWS) }))
    .mutation(async ({ ctx, input }) => {
      await loadHead(ctx, input.id, 'edit');
      return ctx.deps.lists.removeRows(input.id, input.rowIds);
    }),

  /** Excel (base64) по списку целиком — всем, кто может его читать. */
  exportXlsx: authedProcedure.input(z.object({ id: z.string(), timeZone: z.string().max(64) })).mutation(async ({ ctx, input }) => {
    await loadHead(ctx, input.id, 'read');
    const l = await ctx.deps.lists.get(input.id);
    if (!l) throw new TRPCError({ code: 'NOT_FOUND' });
    return listXlsx(l, input);
  }),

  setVisibility: activeProcedure
    .input(z.object({ id: z.string(), version: z.number().int(), visibility: DossierVisibility }))
    .mutation(async ({ ctx, input }) => {
      await loadHead(ctx, input.id, 'manage');
      return present(ctx, await ctx.deps.lists.update(input.id, input.version, { visibility: input.visibility }));
    }),

  share: activeProcedure
    .input(z.object({ id: z.string(), username: z.string().min(2).max(64), role: ShareRole }))
    .mutation(async ({ ctx, input }) => {
      const l = await loadHead(ctx, input.id, 'manage');
      const u = await ctx.deps.users.findByUsername(input.username);
      if (!u) throw new TRPCError({ code: 'NOT_FOUND', message: 'USER_NOT_FOUND' });
      if (u.id === l.ownerId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'SELF_SHARE' });
      const shares = [...l.shares.filter((s) => s.userId !== u.id), { userId: u.id, displayName: u.displayName, role: input.role }];
      const next = await ctx.deps.lists.setShares(input.id, shares, ctx.user.id);
      return present(ctx, l.visibility === 'private' ? await ctx.deps.lists.update(input.id, next.version, { visibility: 'shared' }) : next);
    }),

  unshare: activeProcedure.input(z.object({ id: z.string(), userId: z.string() })).mutation(async ({ ctx, input }) => {
    const l = await loadHead(ctx, input.id, 'manage');
    return present(ctx, await ctx.deps.lists.setShares(input.id, l.shares.filter((s) => s.userId !== input.userId), ctx.user.id));
  }),

  remove: activeProcedure.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    await loadHead(ctx, input.id, 'manage');
    await ctx.deps.lists.remove(input.id);
    return true;
  }),
});
