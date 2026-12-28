import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  ExportRequest, Fact, PdfRequest, GraphEdge, GraphNode, Hypothesis, HypothesisArgument, HypothesisStance, InvestigationVisibility, ShareRole,
  factStamp, hypothesisStamp, newId, type Investigation,
} from '@ft/shared';
import { withEdgeSides } from '@ft/shared';
import { badParentNodes, sameLevelEdges } from '@ft/shared';
import { allows, can, roleOfInvestigation, type Action } from '../authz.ts';
import { exportInvestigation } from '../export/build.ts';
import { investigationPdf } from '../pdf/report.ts';
import { activeProcedure, authedProcedure, checkOpening, exportProcedure, packageProcedure, router, type Ctx } from '../trpc.ts';
import { VersionConflict } from '../ports.ts';
import { Base, checkBase } from './stamps.ts';
import { TagIds, checkTagIds } from './tags.ts';
import { confirmedRecipient, notifyShared } from '../notify/share.ts';
import { ShareTargetInput } from '@ft/shared';

async function load(ctx: Ctx, id: string, action: Action): Promise<Investigation> {
  const inv = await ctx.deps.investigations.get(id);
  const uid = ctx.user?.id ?? null;
  const role = inv && roleOfInvestigation(uid, inv);
  if (!inv || !allows(role, 'read')) throw new TRPCError({ code: 'NOT_FOUND' });
  if (!allows(role, action)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
  return inv;
}

/** Список доступа и публичную ссылку видит только владелец; привязки к досье — только доступным для чтения. */
async function present(ctx: Ctx, inv: Investigation) {
  const uid = ctx.user?.id ?? null;
  const role = roleOfInvestigation(uid, inv) ?? 'viewer';
  const dossierIds = inv.nodes.flatMap((n) => (n.dossierId ? [n.dossierId] : []));
  const readable = new Set((await ctx.deps.dossiers.heads(dossierIds, { noCovers: true })).filter((h) => can(uid, 'read', h)).map((h) => h.id));
  return {
    ...inv,
    shares: role === 'owner' ? inv.shares : [],
    publicToken: role === 'owner' ? inv.publicToken : null,
    nodes: inv.nodes.map((n) => ({ ...n, dossierId: n.dossierId && readable.has(n.dossierId) ? n.dossierId : null })),
    role,
  };
}

const now = () => new Date().toISOString();

/**
 * Правка факта или гипотезы: сверка с базой и запись — по одной версии расследования. Изменили что-то рядом (например,
 * автосохранение графа) между чтением и записью — сверяем заново, а не отказываем.
 */
async function editEntry(ctx: Ctx, id: string, write: (inv: Investigation) => Promise<Investigation>) {
  for (let attempt = 1; ; attempt++) {
    const inv = await load(ctx, id, 'edit');
    try {
      return await present(ctx, await write(inv));
    } catch (e) {
      if (!(e instanceof VersionConflict) || attempt >= 5) throw e;
    }
  }
}

export const investigationsRouter = router({
  list: authedProcedure
    .input(z.object({
      scope: z.enum(['all', 'mine', 'shared', 'public']),
      title: z.string().max(256).optional(),
      tagIds: z.array(z.string()).max(50).optional(),
    }))
    .query(({ ctx, input: { scope, ...filter } }) => ctx.deps.investigations.list(ctx.user.id, scope, filter)),

  /** Публичные — любому вошедшему; без входа они открываются по ссылке (routers/publicLink.ts). */
  get: authedProcedure.input(z.object({ id: z.string() })).query(async ({ ctx, input }) => present(ctx, await load(ctx, input.id, 'read'))),

  create: activeProcedure
    .input(z.object({ title: z.string().trim().min(1).max(256), descriptionMd: z.string().max(100_000).default('') }))
    .mutation(({ ctx, input }) => ctx.deps.investigations.create({ ...input, ownerId: ctx.user.id })),

  update: activeProcedure
    .input(z.object({
      id: z.string(),
      version: z.number().int(),
      patch: z.object({ title: z.string().trim().min(1).max(256), descriptionMd: z.string().max(100_000), tagIds: TagIds }).partial(),
    }))
    .mutation(async ({ ctx, input }) => {
      const inv = await load(ctx, input.id, 'edit');
      const patch = { ...input.patch };
      if (patch.tagIds) patch.tagIds = await checkTagIds(ctx, inv.tags, patch.tagIds);
      return present(ctx, await ctx.deps.investigations.update(input.id, input.version, patch));
    }),

  saveGraph: activeProcedure
    .input(z.object({ id: z.string(), version: z.number().int(), nodes: z.array(GraphNode).max(2000), edges: z.array(GraphEdge).max(5000) }))
    .mutation(async ({ ctx, input }) => {
      const inv = await load(ctx, input.id, 'edit');
      // Привязать узел можно только к досье, которое правящий может читать. Привязки к недоступным ему досье
      // (поставил владелец; present() их от него скрывает, и редактор присылает null) сохраняются как были.
      const stored = new Map(inv.nodes.map((n) => [n.id, n.dossierId]));
      const involved = [...input.nodes.map((n) => n.dossierId), ...stored.values()].filter((x): x is string => !!x);
      const readable = new Set((await ctx.deps.dossiers.heads(involved, { noCovers: true })).filter((h) => can(ctx.user.id, 'read', h)).map((h) => h.id));
      const nodes = input.nodes.map((n) => {
        const prev = stored.get(n.id) ?? null;
        // Новая привязка к недоступному досье — отказ; прежняя (такая же) остаётся.
        if (n.dossierId && n.dossierId !== prev && !readable.has(n.dossierId)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_NODE_DOSSIER' });
        // Привязку «сняли» потому, что не видели её: возвращаем прежнюю.
        if (!n.dossierId && prev && !readable.has(prev)) return { ...n, dossierId: prev };
        return n;
      });
      // Два уровня: контейнер внутреннего графа — существующий узел верхнего уровня. Связи — в пределах уровня.
      if (badParentNodes(nodes).length) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_GRAPH_LEVEL' });
      // Связь без одного из узлов (узел удалён, а связь прислана) не сохраняется: база отвергла бы её ошибкой сервера.
      const nodeIds = new Set(nodes.map((n) => n.id));
      const edges = sameLevelEdges(nodes, input.edges.filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target))).map(withEdgeSides);
      return present(ctx, await ctx.deps.investigations.saveGraph(input.id, input.version, nodes, edges));
    }),

  upsertFact: activeProcedure
    .input(z.object({ id: z.string(), base: Base, fact: Fact.omit({ id: true, createdAt: true }).extend({ id: z.string().optional() }) }))
    .mutation(({ ctx, input }) => editEntry(ctx, input.id, (inv) => {
      const prev = inv.facts.find((f) => f.id === input.fact.id);
      checkBase(input.base, prev && factStamp(prev));
      const fact = { ...input.fact, id: prev?.id ?? newId(), createdAt: prev?.createdAt ?? now() };
      return ctx.deps.investigations.upsertFact(input.id, fact, ctx.user.id, inv.version);
    })),

  removeFact: activeProcedure.input(z.object({ id: z.string(), factId: z.string() })).mutation(async ({ ctx, input }) => {
    await load(ctx, input.id, 'edit');
    return present(ctx, await ctx.deps.investigations.removeFact(input.id, input.factId));
  }),

  upsertHypothesis: activeProcedure
    .input(z.object({
      id: z.string(),
      base: Base,
      hypothesis: Hypothesis.omit({ id: true, createdAt: true, args: true }).extend({
        id: z.string().optional(),
        // Доводы: новому id и время создания даёт сервер; без поля (прежний клиент) доводы остаются как были.
        args: z.array(HypothesisArgument.omit({ id: true, createdAt: true }).extend({ id: z.string().optional() })).max(200).optional(),
      }),
    }))
    .mutation(({ ctx, input }) => editEntry(ctx, input.id, (inv) => {
      const prev = inv.hypotheses.find((h) => h.id === input.hypothesis.id);
      checkBase(input.base, prev && hypothesisStamp(prev));
      const old = new Map((prev?.args ?? []).map((a) => [a.id, a]));
      const args = input.hypothesis.args
        ? input.hypothesis.args.map((a) => {
            const was = a.id ? old.get(a.id) : undefined;
            return { id: was?.id ?? newId(), stance: a.stance, textMd: a.textMd, createdAt: was?.createdAt ?? now() };
          })
        : prev?.args ?? [];
      // Отметки фактов редактор гипотезы не меняет: с base берутся те, что стоят сейчас (setEvidence).
      const evidence = input.base !== undefined && prev ? prev.evidence : input.hypothesis.evidence;
      const h = { ...input.hypothesis, evidence, args, id: prev?.id ?? newId(), createdAt: prev?.createdAt ?? now() };
      return ctx.deps.investigations.upsertHypothesis(input.id, h, ctx.user.id, inv.version);
    })),

  /** Отметить факт подкрепляющим или противоречащим (null — снять отметку); остальное в гипотезе не трогается. */
  setEvidence: activeProcedure
    .input(z.object({ id: z.string(), hypothesisId: z.string(), factId: z.string(), stance: HypothesisStance.nullable() }))
    .mutation(({ ctx, input }) => editEntry(ctx, input.id, (inv) => {
      const h = inv.hypotheses.find((x) => x.id === input.hypothesisId);
      if (!h || !inv.facts.some((f) => f.id === input.factId)) throw new TRPCError({ code: 'NOT_FOUND' });
      const evidence = h.evidence.filter((e) => e.factId !== input.factId);
      if (input.stance) evidence.push({ factId: input.factId, stance: input.stance });
      return ctx.deps.investigations.upsertHypothesis(input.id, { ...h, evidence }, ctx.user.id, inv.version);
    })),

  removeHypothesis: activeProcedure.input(z.object({ id: z.string(), hypothesisId: z.string() })).mutation(async ({ ctx, input }) => {
    await load(ctx, input.id, 'edit');
    return present(ctx, await ctx.deps.investigations.removeHypothesis(input.id, input.hypothesisId));
  }),

  /** public — открыть по ссылке /p/<токен> без входа (public/view.ts); другое значение прежнюю ссылку гасит навсегда. */
  setVisibility: authedProcedure
    .input(z.object({ id: z.string(), version: z.number().int(), visibility: InvestigationVisibility }))
    .mutation(async ({ ctx, input }) => {
      checkOpening(ctx.user, (await load(ctx, input.id, 'manage')).visibility, input.visibility);
      return present(ctx, await ctx.deps.investigations.update(input.id, input.version, { visibility: input.visibility }));
    }),

  share: activeProcedure
    .input(z.object({ id: z.string(), target: ShareTargetInput, recipientId: z.string().min(1).max(64), role: ShareRole }))
    .mutation(async ({ ctx, input }) => {
      const inv = await load(ctx, input.id, 'manage');
      const u = await confirmedRecipient(ctx.deps, input.target, input.recipientId);
      if (u.id === inv.ownerId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'SELF_SHARE' });
      const prevRole = inv.shares.find((s) => s.userId === u.id)?.role ?? null;
      const shares = [...inv.shares.filter((s) => s.userId !== u.id), { userId: u.id, displayName: u.displayName, role: input.role }];
      const next = await ctx.deps.investigations.setShares(input.id, shares, ctx.user.id, inv.version, true);
      const out = await present(ctx, next);
      await notifyShared(ctx, 'investigation', input.id, u.id, input.role, prevRole);
      return out;
    }),

  unshare: activeProcedure.input(z.object({ id: z.string(), userId: z.string() })).mutation(async ({ ctx, input }) => {
    const inv = await load(ctx, input.id, 'manage');
    return present(ctx, await ctx.deps.investigations.setShares(input.id, inv.shares.filter((s) => s.userId !== input.userId), ctx.user.id, inv.version, false));
  }),

  /** Файл экспорта (ZIP, base64): досье узлов — только те, что экспортирующий может читать. */
  exportFile: packageProcedure.input(ExportRequest).mutation(async ({ ctx, input }) => {
    const inv = await load(ctx, input.id, 'read');
    return exportInvestigation(ctx.deps, ctx.user.id, inv, input);
  }),

  /** PDF-отчёт (base64): досье узлов — только те, что пользователь может читать. */
  exportPdf: exportProcedure.input(PdfRequest).mutation(async ({ ctx, input }) => {
    const inv = await load(ctx, input.id, 'read');
    return investigationPdf(ctx.deps, ctx.user.id, inv, input);
  }),

  remove: activeProcedure.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    await load(ctx, input.id, 'manage');
    await ctx.deps.investigations.remove(input.id);
    return true;
  }),
});
