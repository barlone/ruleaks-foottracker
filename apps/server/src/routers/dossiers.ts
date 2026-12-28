import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  AttributeItem, DossierItem, DossierKind, DossierVisibility, ExportRequest, LinkItem, PdfRequest, MediaItem, NoteItem, PostItem, ShareRole,
  SnapshotItem, DOSSIER_MEDIA_MAX_BYTES, MEDIA_FILE_MAX_BYTES, dossierMediaBytes, archivesOf, findDuplicate, itemIdentity, itemImages, itemStamp, markDuplicates, mediaBytes, newId, serverMediaRef,
  pairAllowed, type Dossier,
} from '@ft/shared';
import { dropDossierStore, finishDeletes } from '../archive/store.ts';
import { dropWorkerSaved } from '../worker-files.ts';
import type { Deps } from '../ports.ts';
import { can, roleOf, type Action } from '../authz.ts';
import { exportDossier } from '../export/build.ts';
import { dossierPdf } from '../pdf/report.ts';
import { Conflict, VersionConflict } from '../ports.ts';
import { activeProcedure, authedProcedure, checkOpening, exportProcedure, packageProcedure, router, type Ctx } from '../trpc.ts';
import { Base, checkBase } from './stamps.ts';
import { TagIds, checkTagIds } from './tags.ts';
import { confirmedRecipient, notifyShared } from '../notify/share.ts';
import { ShareTargetInput } from '@ft/shared';

const omitBase = { id: true, position: true, createdAt: true } as const;
const NewItem = z.discriminatedUnion('type', [
  AttributeItem.omit(omitBase),
  LinkItem.omit(omitBase),
  MediaItem.omit(omitBase),
  NoteItem.omit(omitBase),
  SnapshotItem.omit(omitBase),
  PostItem.omit(omitBase),
]);

async function load(ctx: Ctx, id: string, action: Action): Promise<Dossier> {
  const d = await ctx.deps.dossiers.get(id);
  // Чужое недоступное досье неотличимо от несуществующего.
  if (!d || !can(ctx.user!.id, 'read', d)) throw new TRPCError({ code: 'NOT_FOUND' });
  if (!can(ctx.user!.id, action, d)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
  return d;
}

/** Кому ещё открыто досье и его публичную ссылку видит только владелец — как в расследованиях и списках. */
const withRole = (ctx: Ctx, d: Dossier) => {
  const role = roleOf(ctx.user!.id, d)!;
  return { ...d, items: hideWorkerPaths(d.items, ctx.user!.id), shares: role === 'owner' ? d.shares : [], publicToken: role === 'owner' ? d.publicToken : null, role };
};

/**
 * Архив, подключённый из папки воркера: путь к файлу на чужом компьютере и имя этого компьютера видит только тот,
 * кто подключил (имена папок — «Клиенты/Иванов…» — не для всех читателей досье). Сам путь нужен лишь серверу
 * (archive/recordFile.ts читает его из базы); запись архивов клиент не пишет, так что срезанное не пропадёт.
 */
export function hideWorkerPaths(items: Dossier['items'], userId: string): Dossier['items'] {
  return items.map((i) => {
    if (i.type !== 'link' || !i.archives?.some((a) => a.by !== userId && a.files.some((f) => f.workerPath || f.workerName))) return i;
    return {
      ...i,
      archives: i.archives.map((a) => (a.by === userId ? a : { ...a, files: a.files.map(({ workerPath: _path, workerName: _name, ...f }) => f) })),
    };
  });
}

/**
 * Новые элементы досье: id, позиция за последней, время. Дубликаты (itemIdentity) имеющихся в досье или элементов
 * самого списка пропускаются. skipped — сколько пропущено без снимков: снимок того же поиска не значение, а источник,
 * и повторный перенос из одного поиска просто не добавляет его второй раз.
 */
/**
 * Архивы страниц у ссылки (LinkItem.archives) ведёт только сервер (archive/save.ts): запись указывает на файл Диска
 * её владельца, и подставленная из браузера отдала бы чужой файл. Из запросов браузера они не принимаются.
 */
function withoutArchives<T extends { type: string }>(item: T): T {
  if (item.type !== 'link' || !('archives' in item)) return item;
  const { archives: _drop, ...rest } = item as T & { archives?: unknown };
  return rest as T;
}

function prepareItems(d: Dossier, inputs: z.infer<typeof NewItem>[]): { items: DossierItem[]; skipped: number } {
  const duplicates = markDuplicates(d.items, inputs);
  let position = Math.max(-1, ...d.items.map((i) => i.position));
  const createdAt = new Date().toISOString();
  const items: DossierItem[] = [];
  let skipped = 0;
  inputs.forEach((input, i) => {
    if (!duplicates[i]) items.push(DossierItem.parse({ ...withoutArchives(input), id: newId(), position: ++position, createdAt }));
    else if (input.type !== 'snapshot') skipped++;
  });
  return { items, skipped };
}

/**
 * Лимиты встроенных медиа (@ft/shared media.ts): один файл ≤ MEDIA_FILE_MAX_BYTES, всё досье ≤ DOSSIER_MEDIA_MAX_BYTES.
 * replacedId — элемент, который заменяется (updateItem): его прежний размер в сумму не входит.
 */
function checkMediaLimits(d: Dossier, added: readonly DossierItem[], replacedId?: string) {
  // Встроенные изображения есть у медиафайлов и у ссылок со снимками страницы.
  const fresh = added.filter((i) => itemImages(i).length);
  if (!fresh.length) return;
  for (const url of fresh.flatMap(itemImages)) {
    if (mediaBytes(url) > MEDIA_FILE_MAX_BYTES) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: `MEDIA_TOO_LARGE: ${Math.ceil(mediaBytes(url) / 1024)} КБ` });
    }
  }
  const used = dossierMediaBytes(d.items.filter((i) => i.id !== replacedId));
  const total = used + dossierMediaBytes(fresh);
  if (total > DOSSIER_MEDIA_MAX_BYTES) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: `MEDIA_QUOTA: занято ${Math.ceil(used / 1024)} КБ из ${DOSSIER_MEDIA_MAX_BYTES / 1024}` });
  }
}

/**
 * Медиафайлы из хранилища сервера (адрес /user-files/media/<досье>/<файл>) в новых или изменённых элементах: файл
 * должен быть загружен в это же досье и не принадлежать другому элементу — иначе удаление элемента убрало бы чужой
 * файл. PDF помечается format = pdf по типу файла, а не по словам браузера. Ответ — элементы и что к чему привязать.
 */
async function checkServerMedia<T extends DossierItem>(deps: Deps, d: Dossier, items: T[]): Promise<{ items: T[]; attach: Array<{ fileId: string; itemId: string }> }> {
  const attach: Array<{ fileId: string; itemId: string }> = [];
  const out: T[] = [];
  for (const i of items) {
    if (i.type !== 'media') {
      out.push(i);
      continue;
    }
    if (i.thumbUrl && serverMediaRef(i.thumbUrl)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'MEDIA_FILE_GONE' });
    const ref = serverMediaRef(i.url);
    if (!ref) {
      out.push(i);
      continue;
    }
    const f = ref.dossierId === d.id ? await deps.archiveStore.get(ref.fileId) : null;
    if (!f || f.kind !== 'media' || f.state !== 'stored' || f.dossierId !== d.id || (f.itemId !== null && f.itemId !== i.id)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'MEDIA_FILE_GONE' });
    }
    if (f.itemId === null) attach.push({ fileId: f.id, itemId: i.id });
    out.push(f.mime === 'application/pdf' ? { ...i, format: 'pdf' as const, embedUrl: undefined } : { ...i, format: undefined, embedUrl: undefined });
  }
  return { items: out, attach };
}

/**
 * Связанная пара атрибутов: родитель — атрибут того же досье, не подчинённый сам, типы — из ATTR_PAIRS
 * (ФИО + дата рождения, паспорт + прочее); у подчинённого нет своих детей.
 */
function parentFits(d: Dossier, item: DossierItem): boolean {
  if (item.type !== 'attribute' || !item.parentId) return true;
  const parent = d.items.find((i) => i.id === item.parentId);
  return parent?.type === 'attribute' && !parent.parentId && parent.id !== item.id && pairAllowed(parent.key, item.key)
    && !d.items.some((i) => i.type === 'attribute' && i.parentId === item.id);
}

function checkAttrParent(d: Dossier, item: DossierItem) {
  if (!parentFits(d, item)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_PARENT' });
}

/**
 * Правка атрибута и его пара. Сменили тип — прежняя связь теряет смысл: и своя, и у подчинённых, которым новый
 * тип не подходит (detach — записать их без родителя). Отказ — только если просят новую негодную связь:
 * сохранённую раньше негодную пару нельзя было бы поправить вообще.
 */
function relink(d: Dossier, item: DossierItem, before: DossierItem): { item: DossierItem; detach: DossierItem[] } {
  if (item.type !== 'attribute') return { item, detach: [] };
  const detach = d.items.flatMap((i) => (i.type === 'attribute' && i.parentId === item.id && !pairAllowed(item.key, i.key) ? [{ ...i, parentId: undefined }] : []));
  const next = detach.length ? { ...d, items: d.items.map((i) => detach.find((x) => x.id === i.id) ?? i) } : d;
  if (parentFits(next, item)) return { item, detach };
  if (before.type === 'attribute' && before.parentId === item.parentId) return { item: { ...item, parentId: undefined }, detach };
  throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_PARENT' });
}

/** Снимок для проверки прав, лимитов и дубликатов должен совпасть с заблокированной версией. */
export async function saveItems(deps: Deps, d: Dossier, actor: string, items: DossierItem[], before?: DossierItem, detach: DossierItem[] = []) {
  const result = await deps.atomic({ kind: 'item', id: d.id }, async (tx) => {
    const current = await tx.dossiers.get(d.id);
    if (!current || !can(actor, 'edit', current)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
    if (current.version !== d.version) throw new VersionConflict(current.version);
    const media = await checkServerMedia(tx, current, items);
    for (const i of detach) await tx.dossiers.updateItem(d.id, i);
    const saved = before ? await tx.dossiers.updateItem(d.id, media.items[0]!) : await tx.dossiers.addItems(d.id, media.items, actor);
    for (const a of media.attach) await tx.archiveStore.attach(a.fileId, a.itemId, d.id);
    const old = before?.type === 'media' ? serverMediaRef(before.url) : null;
    const replacement = media.items[0];
    const retired = old && old.dossierId === d.id && replacement?.type === 'media' && serverMediaRef(replacement.url)?.fileId !== old.fileId
      ? (await tx.archiveStore.byDossier(d.id, before!.id)).filter((f) => f.id === old.fileId) : [];
    return { saved, gone: retired.length ? await tx.archiveStore.markDeleting(retired.map((f) => f.id)) : [] };
  });
  await finishDeletes(deps, result.gone);
  return result.saved;
}

/**
 * Правка элементов: проверка и запись — по одной версии досье. Сохранили что-то рядом (название, другой элемент) между
 * чтением и записью — проверяем по новой версии заново, а не отказываем: сами элементы сверяются отпечатком (base).
 */
async function editItems<T>(ctx: Ctx, id: string, write: (d: Dossier) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const d = await load(ctx, id, 'edit');
    try {
      return await write(d);
    } catch (e) {
      if (!(e instanceof VersionConflict) || attempt >= 5) throw e;
    }
  }
}

/** Поля вида (setItemView) — как стоят в базе. */
const viewOf = (i: DossierItem) =>
  i.type === 'attribute' ? { color: i.color, parentId: i.parentId } : i.type === 'note' ? { collapsed: i.collapsed } : {};

export const dossiersRouter = router({
  list: authedProcedure
    .input(z.object({
      scope: z.enum(['all', 'mine', 'shared']),
      title: z.string().max(256).optional(),
      tagIds: z.array(z.string()).max(50).optional(),
    }))
    .query(({ ctx, input: { scope, ...filter } }) => ctx.deps.dossiers.list(ctx.user.id, scope, filter)),

  /** Короткий список для выбора досье (добавить в досье, привязать узел графа). */
  options: authedProcedure.query(async ({ ctx }) => {
    const [mine, shared] = await Promise.all([
      ctx.deps.dossiers.list(ctx.user.id, 'mine', { noCovers: true }),
      ctx.deps.dossiers.list(ctx.user.id, 'shared', { noCovers: true }),
    ]);
    return [...mine, ...shared].map((d) => ({ id: d.id, title: d.title, kind: d.kind, role: d.role }));
  }),

  /**
   * Обложки досье для узлов графа расследования: только доступные для чтения, одним запросом. Отдельно от
   * самого расследования — фото бывают по мегабайту, а граф пересылается при каждом сохранении.
   */
  covers: authedProcedure.input(z.object({ ids: z.array(z.string()).max(2000) })).query(async ({ ctx, input }) => {
    const heads = await ctx.deps.dossiers.heads([...new Set(input.ids)]);
    return Object.fromEntries(heads.filter((h) => h.coverMediaUrl && can(ctx.user.id, 'read', h)).map((h) => [h.id, h.coverMediaUrl!]));
  }),

  get: authedProcedure.input(z.object({ id: z.string() })).query(async ({ ctx, input }) => {
    const d = await load(ctx, input.id, 'read');
    // Участникам нужны только название и обложка — шапки, а не полные досье с элементами.
    const heads = new Map((await ctx.deps.dossiers.heads(d.memberIds)).map((h) => [h.id, h]));
    return {
      ...withRole(ctx, d),
      members: d.memberIds.flatMap((id) => {
        const m = heads.get(id);
        return m && can(ctx.user.id, 'read', m) ? [{ id: m.id, title: m.title, coverMediaUrl: m.coverMediaUrl }] : [];
      }),
    };
  }),

  create: activeProcedure
    .input(z.object({ kind: DossierKind, title: z.string().trim().min(1).max(256), summaryMd: z.string().max(100_000).default('') }))
    .mutation(({ ctx, input }) => ctx.deps.dossiers.create({ ...input, ownerId: ctx.user.id })),

  update: activeProcedure
    .input(z.object({
      id: z.string(),
      version: z.number().int(),
      patch: z.object({
        title: z.string().trim().min(1).max(256),
        summaryMd: z.string().max(100_000),
        tagIds: TagIds,
        memberIds: z.array(z.string()),
        coverMediaUrl: z.string().nullable(),
      }).partial(),
    }))
    .mutation(async ({ ctx, input }) => {
      const d = await load(ctx, input.id, 'edit');
      const patch = { ...input.patch };
      if (patch.tagIds) patch.tagIds = await checkTagIds(ctx, d.tags, patch.tagIds);
      if (patch.memberIds) {
        // Участники есть только у группы.
        if (d.kind !== 'group') throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_MEMBERS' });
        // Добавить в группу можно только досье, которое правящий может читать (саму группу — нет);
        // уже состоящие участники остаются, даже если правящему они недоступны (их поставил владелец).
        const added = [...new Set(patch.memberIds)].filter((m) => !d.memberIds.includes(m));
        const readable = new Set((await ctx.deps.dossiers.heads(added, { noCovers: true })).filter((h) => can(ctx.user.id, 'read', h)).map((h) => h.id));
        if (added.some((m) => m === d.id || !readable.has(m))) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_MEMBERS' });
        patch.memberIds = [...new Set(patch.memberIds)];
      }
      return withRole(ctx, await ctx.deps.dossiers.update(input.id, input.version, patch));
    }),

  /** Один элемент (ручное добавление): дубликат — ошибка, чтобы окно осталось открытым и показало причину. */
  addItem: activeProcedure.input(z.object({ id: z.string(), item: NewItem })).mutation(({ ctx, input }) => editItems(ctx, input.id, async (d) => {
    const { items } = prepareItems(d, [input.item]);
    if (!items.length) throw new Conflict('DUPLICATE_ITEM');
    checkMediaLimits(d, items);
    for (const i of items) checkAttrParent(d, i);
    return withRole(ctx, await saveItems(ctx.deps, d, ctx.user.id, items));
  })),

  /**
   * Несколько элементов за один запрос (перенос из поиска): одна транзакция, один ответ.
   * Дубликаты пропускаются, остальное добавляется; skipped — сколько пропущено.
   */
  addItems: activeProcedure.input(z.object({ id: z.string(), items: z.array(NewItem).min(1).max(500) })).mutation(({ ctx, input }) => editItems(ctx, input.id, async (d) => {
    const { items, skipped } = prepareItems(d, input.items);
    checkMediaLimits(d, items);
    for (const i of items) checkAttrParent(d, i);
    const saved = items.length ? await saveItems(ctx.deps, d, ctx.user.id, items) : d;
    return { ...withRole(ctx, saved), skipped };
  })),

  /** base — отпечаток элемента, каким его видел редактор (itemStamp): элемент с тех пор изменили — ITEM_CHANGED. */
  updateItem: activeProcedure.input(z.object({ id: z.string(), item: DossierItem, base: Base })).mutation(({ ctx, input }) => editItems(ctx, input.id, async (d) => {
    const before = d.items.find((i) => i.id === input.item.id);
    checkBase(input.base, before && itemStamp(before));
    if (!before || before.type !== input.item.type) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_ID' });
    // Значение не менялось — не дубликат: старые повторы, появившиеся до этой проверки, можно править.
    if (before && itemIdentity(before) !== itemIdentity(input.item) && findDuplicate(d.items, input.item)) {
      throw new Conflict('DUPLICATE_ITEM');
    }
    // Вид и место правят отдельно (setItemView, reorderItems): в открытой давно форме они могли устареть.
    const { item, detach } = relink(d, input.base === undefined ? input.item : { ...input.item, ...viewOf(before), position: before.position } as DossierItem, before);
    checkMediaLimits(d, [item], item.id);
    // Архивы ссылки остаются те, что записал сервер.
    const linked = item.type === 'link' ? { ...withoutArchives(item), archives: before.type !== 'link' ? undefined : before.url === item.url ? before.archives : archivesOf(before.archives, before.url) } : item;
    return withRole(ctx, await saveItems(ctx.deps, d, ctx.user.id, [linked], before, detach));
  })),

  /**
   * Вид элемента: свёрнута ли заметка, цветная метка и родитель атрибута (null — убрать). Содержимое берётся из базы —
   * страница, открытая до чужой правки, не вернёт прежний текст.
   */
  setItemView: activeProcedure
    .input(z.object({
      id: z.string(), itemId: z.string(),
      view: z.union([
        z.object({ collapsed: z.boolean() }).strict(),
        z.object({ color: AttributeItem.shape.color.unwrap().nullable() }).strict(),
        z.object({ parentId: z.string().max(64).nullable() }).strict(),
      ]),
    }))
    .mutation(({ ctx, input: { id, itemId, view } }) => editItems(ctx, id, async (d) => {
      const before = d.items.find((i) => i.id === itemId);
      if (!before || before.type !== ('collapsed' in view ? 'note' : 'attribute')) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_ID' });
      const patch = Object.fromEntries(Object.entries(view).map(([k, v]) => [k, v || undefined]));
      const { item, detach } = relink(d, { ...before, ...patch } as DossierItem, before);
      return withRole(ctx, await saveItems(ctx.deps, d, ctx.user.id, [item], before, detach));
    })),

  removeItem: activeProcedure.input(z.object({ id: z.string(), itemId: z.string() })).mutation(async ({ ctx, input }) => {
    await load(ctx, input.id, 'edit');
    // Досье читается заново под блокировкой: правка или архив страницы, пришедшие в это же время, не теряются.
    const { after, gone } = await ctx.deps.atomic({ kind: 'item', id: input.id }, async (tx) => {
      const d = await tx.dossiers.get(input.id);
      if (!d || !can(ctx.user.id, 'edit', d)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
      // Подчинённые атрибуты удалённого родителя становятся обычными.
      for (const i of d.items) {
        if (i.type === 'attribute' && i.parentId === input.itemId) await tx.dossiers.updateItem(input.id, { ...i, parentId: undefined });
      }
      // Файлы элемента в хранилище сервера (архивы ссылки, медиафайл) — по учёту хранилища, а не по записи в элементе.
      const files = await tx.archiveStore.byDossier(input.id, input.itemId);
      return {
        after: await tx.dossiers.removeItem(input.id, input.itemId),
        gone: files.length ? await tx.archiveStore.markDeleting(files.map((f) => f.id)) : [],
      };
    });
    await finishDeletes(ctx.deps, gone);
    return withRole(ctx, after);
  }),

  reorderItems: activeProcedure.input(z.object({ id: z.string(), orderedIds: z.array(z.string()) })).mutation(async ({ ctx, input }) => {
    await load(ctx, input.id, 'edit');
    return withRole(ctx, await ctx.deps.dossiers.reorderItems(input.id, input.orderedIds));
  }),

  /** public — открыть по ссылке /p/<токен> без входа (public/view.ts); другое значение прежнюю ссылку гасит навсегда. */
  setVisibility: authedProcedure
    .input(z.object({ id: z.string(), version: z.number().int(), visibility: DossierVisibility }))
    .mutation(async ({ ctx, input }) => {
      checkOpening(ctx.user, (await load(ctx, input.id, 'manage')).visibility, input.visibility);
      return withRole(ctx, await ctx.deps.dossiers.update(input.id, input.version, { visibility: input.visibility }));
    }),

  /** Поделиться с исследователем по @username или Telegram ID (parseShareTarget). */
  share: activeProcedure
    .input(z.object({ id: z.string(), target: ShareTargetInput, recipientId: z.string().min(1).max(64), role: ShareRole }))
    .mutation(async ({ ctx, input }) => {
      const d = await load(ctx, input.id, 'manage');
      const u = await confirmedRecipient(ctx.deps, input.target, input.recipientId);
      if (u.id === d.ownerId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'SELF_SHARE' });
      const prevRole = d.shares.find((s) => s.userId === u.id)?.role ?? null;
      const shares = [...d.shares.filter((s) => s.userId !== u.id), { userId: u.id, displayName: u.displayName, role: input.role }];
      const next = await ctx.deps.dossiers.setShares(input.id, shares, ctx.user.id, d.version, true);
      const out = withRole(ctx, next);
      await notifyShared(ctx, 'dossier', input.id, u.id, input.role, prevRole);
      return out;
    }),

  unshare: activeProcedure.input(z.object({ id: z.string(), userId: z.string() })).mutation(async ({ ctx, input }) => {
    const d = await load(ctx, input.id, 'manage');
    return withRole(ctx, await ctx.deps.dossiers.setShares(input.id, d.shares.filter((s) => s.userId !== input.userId), ctx.user.id, d.version, false));
  }),

  /** Файл экспорта (ZIP, base64) — всем, кто может читать досье; мутация, чтобы пароль не попал в URL. */
  exportFile: packageProcedure.input(ExportRequest).mutation(async ({ ctx, input }) => {
    const d = await load(ctx, input.id, 'read');
    return exportDossier(ctx.deps, ctx.user.id, d, input);
  }),

  /** PDF-отчёт (base64); пароль — шифрование самого PDF. */
  exportPdf: exportProcedure.input(PdfRequest).mutation(async ({ ctx, input }) => {
    const d = await load(ctx, input.id, 'read');
    return dossierPdf(ctx.deps, ctx.user.id, d, input);
  }),

  remove: activeProcedure.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    const d = await load(ctx, input.id, 'manage');
    await ctx.deps.dossiers.remove(input.id);
    // Вместе с досье уходят его архивы и медиафайлы из хранилища сервера (место возвращается тем, кто их сохранял)
    // и архивы, сохранённые сайтом в папки воркеров (кто не на связи — уберёт сверка).
    await dropDossierStore(ctx.deps, input.id);
    await dropWorkerSaved(ctx.deps, d.items.flatMap((i) => (i.type === 'link' ? i.archives ?? [] : [])));
    return true;
  }),
});
