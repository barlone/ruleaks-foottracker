import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { DossierVisibility, LIST_MAX_COLUMNS, LIST_MAX_ROWS, ListCellEdit, ListColumn, ListDedupe, ListRow, ListSort, ShareRole, dedupeListRows, listDedupeColumns, sortListRows, type DataList } from '@ft/shared';
import { can, roleOf, type Action } from '../authz.ts';
import type { DataListHead } from '../ports.ts';
import { listXlsx } from '../xlsx/listBook.ts';
import { activeProcedure, authedProcedure, checkOpening, exportProcedure, router, type Ctx } from '../trpc.ts';
import { TagIds, checkTagIds } from './tags.ts';
import { confirmedRecipient, notifyShared } from '../notify/share.ts';
import { ShareTargetInput } from '@ft/shared';

// Списки («пакетные операции»): именованные таблицы с типизированными колонками. Доступ — как у досье:
// личный, общий (по списку доступа) или публичный (ещё и по ссылке, без входа — routers/publicLink.ts).

/** Список без строк — права и структура; чужой недоступный список — NOT_FOUND. */
async function loadHead(ctx: Ctx, id: string, action: Action): Promise<DataListHead> {
  const l = await ctx.deps.lists.head(id);
  const uid = ctx.user?.id ?? null;
  if (!l || !can(uid, 'read', l)) throw new TRPCError({ code: 'NOT_FOUND' });
  if (!can(uid, action, l)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
  return l;
}

/** Список доступа и публичную ссылку видит только владелец. */
function present(ctx: Ctx, l: DataList) {
  const role = roleOf(ctx.user?.id ?? null, l) ?? 'viewer';
  return { ...l, shares: role === 'owner' ? l.shares : [], publicToken: role === 'owner' ? l.publicToken : null, role };
}

/** Значения для «неизменяемых» колонок (заливка — не значение, она разрешена): правка со страницы, открытой до того, как колонку сделали неизменяемой. */
function refuseLocked(l: DataListHead, columnIds: Iterable<string>) {
  const locked = new Set(l.columns.filter((c) => c.locked).map((c) => c.id));
  if (!locked.size) return;
  for (const id of columnIds) if (locked.has(id)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'LIST_COLUMN_LOCKED' });
}

const Columns = z.array(ListColumn).max(LIST_MAX_COLUMNS).refine((cols) => new Set(cols.map((c) => c.id)).size === cols.length, 'DUPLICATE_COLUMN');

export const listsRouter = router({
  list: authedProcedure
    .input(z.object({
      scope: z.enum(['all', 'mine', 'shared']),
      title: z.string().max(256).optional(),
      tagIds: z.array(z.string()).max(50).optional(),
    }))
    .query(({ ctx, input }) => ctx.deps.lists.list(ctx.user.id, input.scope, { title: input.title, tagIds: input.tagIds })),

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
      // Новые теги — только из словаря правящего.
      const patch = tagIds ? { ...rest, tagIds: await checkTagIds(ctx, l.tags, tagIds) } : rest;
      return present(ctx, await ctx.deps.lists.update(input.id, input.version, patch));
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
      refuseLocked(l, input.rows.flatMap((r) => Object.keys(r.cells).filter((id) => r.cells[id])));
      // Повтор прерванной загрузки шлёт и уже добавленные строки: место занимают только новые.
      if (l.rowCount + input.rows.length > LIST_MAX_ROWS
        && l.rowCount + input.rows.length - (await ctx.deps.lists.hasRows(input.id, input.rows.map((r) => r.id))) > LIST_MAX_ROWS) throw new TRPCError({ code: 'BAD_REQUEST', message: 'LIST_ROWS_LIMIT' });
      return ctx.deps.lists.addRows(input.id, input.rows, input.at);
    }),

  setCells: activeProcedure
    .input(z.object({ id: z.string(), cells: z.array(ListCellEdit).min(1).max(50_000) }))
    .mutation(async ({ ctx, input }) => {
      refuseLocked(await loadHead(ctx, input.id, 'edit'), input.cells.map((c) => c.columnId));
      return ctx.deps.lists.setCells(input.id, input.cells);
    }),

  removeRows: activeProcedure
    .input(z.object({ id: z.string(), rowIds: z.array(z.string()).min(1).max(LIST_MAX_ROWS) }))
    .mutation(async ({ ctx, input }) => {
      await loadHead(ctx, input.id, 'edit');
      return ctx.deps.lists.removeRows(input.id, input.rowIds);
    }),

  /**
   * Дедупликация: значения колонки становятся уникальными, строки-повторы сливаются в первую. version — с какой
   * структурой её настраивали: действия заданы по колонкам, а отменить операцию нельзя.
   */
  dedupe: activeProcedure
    .input(z.object({ id: z.string(), version: z.number().int(), op: ListDedupe }))
    .mutation(async ({ ctx, input }) => {
      const l = await loadHead(ctx, input.id, 'edit');
      if (l.version !== input.version) throw new TRPCError({ code: 'CONFLICT', message: 'VERSION_CONFLICT' });
      if (!listDedupeColumns(l.columns).some((c) => c.id === input.op.columnId)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_COLUMN' });
      const { stamp, result } = await ctx.deps.lists.rewriteRows(input.id, input.version, (rows, columns) => dedupeListRows(rows, columns, input.op));
      return { ...stamp, removed: result.removed.length, cut: result.cut };
    }),

  /** Сортировка строк списка: новый порядок сохраняется, прежний не восстановить. */
  sort: activeProcedure
    .input(z.object({ id: z.string(), version: z.number().int(), op: ListSort }))
    .mutation(async ({ ctx, input }) => {
      const l = await loadHead(ctx, input.id, 'edit');
      if (l.version !== input.version) throw new TRPCError({ code: 'CONFLICT', message: 'VERSION_CONFLICT' });
      if (input.op.keys.some((k) => !l.columns.some((c) => c.id === k.columnId))) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_COLUMN' });
      const { stamp } = await ctx.deps.lists.rewriteRows(input.id, input.version, (rows, columns) => ({ changed: [], removed: [], order: sortListRows(rows, columns, input.op) }));
      return stamp;
    }),

  /** Excel (base64) по списку целиком — всем, кто может его читать. */
  exportXlsx: exportProcedure.input(z.object({ id: z.string(), timeZone: z.string().max(64) })).mutation(async ({ ctx, input }) => {
    await loadHead(ctx, input.id, 'read');
    const l = await ctx.deps.lists.get(input.id);
    if (!l) throw new TRPCError({ code: 'NOT_FOUND' });
    return listXlsx(l, input);
  }),

  /** public — открыть по ссылке /p/<токен> без входа (public/view.ts); другое значение прежнюю ссылку гасит навсегда. */
  setVisibility: authedProcedure
    .input(z.object({ id: z.string(), version: z.number().int(), visibility: DossierVisibility }))
    .mutation(async ({ ctx, input }) => {
      checkOpening(ctx.user, (await loadHead(ctx, input.id, 'manage')).visibility, input.visibility);
      return present(ctx, await ctx.deps.lists.update(input.id, input.version, { visibility: input.visibility }));
    }),

  share: activeProcedure
    .input(z.object({ id: z.string(), target: ShareTargetInput, recipientId: z.string().min(1).max(64), role: ShareRole }))
    .mutation(async ({ ctx, input }) => {
      const l = await loadHead(ctx, input.id, 'manage');
      const u = await confirmedRecipient(ctx.deps, input.target, input.recipientId);
      if (u.id === l.ownerId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'SELF_SHARE' });
      const prevRole = l.shares.find((s) => s.userId === u.id)?.role ?? null;
      const shares = [...l.shares.filter((s) => s.userId !== u.id), { userId: u.id, displayName: u.displayName, role: input.role }];
      const next = await ctx.deps.lists.setShares(input.id, shares, ctx.user.id, l.version, true);
      const out = present(ctx, next);
      await notifyShared(ctx, 'list', input.id, u.id, input.role, prevRole);
      return out;
    }),

  unshare: activeProcedure.input(z.object({ id: z.string(), userId: z.string() })).mutation(async ({ ctx, input }) => {
    const l = await loadHead(ctx, input.id, 'manage');
    return present(ctx, await ctx.deps.lists.setShares(input.id, l.shares.filter((s) => s.userId !== input.userId), ctx.user.id, l.version, false));
  }),

  remove: activeProcedure.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    await loadHead(ctx, input.id, 'manage');
    await ctx.deps.lists.remove(input.id);
    return true;
  }),
});
