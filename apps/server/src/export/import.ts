import { createHash } from 'node:crypto';
import {
  DEFAULT_TAG_COLOR, Dossier, DossierItem, EXPORT_LINK_PREFIX, Fact, GraphEdge, GraphNode, Hypothesis, Investigation,
  TagColor, TagText, serverMediaRef, newId, normalizeRelationText,
  type ExportDossier, type ExportDossierItem, type ExportImage, type ExportInvestigation, type Source,
} from '@ft/shared';
import { withEdgeSides } from '@ft/shared';
import { sameLevelEdges } from '@ft/shared';
import type { z } from 'zod';
import { CommitUnknown } from '../adapters/postgres/db.ts';
import { replaceLinks } from './links.ts';
import { Conflict, VersionConflict, type StoredArchiveFile, type Deps, type DossierContent, type InvestigationContent } from '../ports.ts';
import { ImportError, MAX_RECORDS, MAX_UNPACKED, countRecords, type ExportPackage } from './read.ts';
import { keepDossier, keepInvestigation, lostArchives } from './merge.ts';
import { dropStored, finishDeletes, offloadDossierMedia, withStoredMedia, type StoredMedia } from '../archive/store.ts';

// Импорт файла экспорта в базу от имени пользователя. Объекты сопоставляются по сквозному uid среди живых объектов
// импортирующего: нашёлся — содержимое перезаписывается целиком (видимость и доступы прежние), нет — создаётся
// новый приватный объект с тем же uid. Теги — из словаря пользователя (недостающие заводятся с цветом из файла),
// типы связей — так же; снимки поиска — скрытые закреплённые записи истории. Связи между персонами файла
// у перезаписываемых досье заменяются связями из файла; связи с досье вне файла не трогаются.

/** Что лежит в файле и что из этого уже есть у пользователя (будет перезаписано). */
export interface ImportPreview {
  root: { type: 'dossier' | 'investigation'; title: string };
  author: string;
  note: string;
  exportedAt: string;
  editable: boolean;
  passwordProtected: boolean;
  dossiers: { title: string; kind: 'person' | 'group'; existing: { id: string; title: string } | null }[];
  investigation: { title: string; nodes: number; facts: number; hypotheses: number; existing: { id: string; title: string } | null } | null;
  relations: number;
  searches: number;
  media: number;
  mediaBytes: number;
  /** Архивы ссылок, которых нет в файле; drive — файлы лежат на Google Диске и там останутся. */
  removedArchives: { title: string; url: string; at: string; files: string[]; drive: boolean }[];
}

async function matches(deps: Deps, userId: string, pkg: ExportPackage) {
  const dUids = pkg.dossiers.flatMap((d) => d.uid ?? []);
  const iUid = pkg.investigation?.uid;
  const ds = dUids.length ? await deps.dossiers.findByUid(userId, dUids) : [];
  const is = iUid ? await deps.investigations.findByUid(userId, [iUid]) : [];
  const relations = ds.length > 1 ? await deps.relations.within(ds.map(d => d.id)) : [];
  return { dossiers: new Map(ds.map((m) => [m.uid, m])), investigation: is[0] ?? null, relations };
}

type Matches = Awaited<ReturnType<typeof matches>>;
export interface ImportPlan { preview: ImportPreview; versions: string }

function versions(m: Matches) {
  const stamp = (v: { uid: string; id: string; version: number }) => [v.uid, v.id, v.version];
  // У изменений связей нет общей версии с досье. В план входит и их содержимое.
  const hash = createHash('sha256');
  hash.update(JSON.stringify([[...m.dossiers.values()].sort((a, b) => a.uid.localeCompare(b.uid)).map(stamp), m.investigation && stamp(m.investigation)]));
  for (const r of m.relations) hash.update(JSON.stringify(r));
  return hash.digest('hex');
}

export function validateContent(pkg: ExportPackage) {
  if (countRecords(pkg) > MAX_RECORDS) throw new ImportError('FILE_TOO_LARGE', 'слишком много записей');
  // Пробное преобразование с временными id: ошибки содержимого видны до подтверждения, а не посреди записи.
  // Картинки при этом не кодируются (probe): их data URL понадобятся только при записи, а здесь заняли бы
  // ещё ~1,3 размера файла памяти впустую.
  const conv = new Converter(pkg, { probe: true });
  for (const d of pkg.dossiers) conv.dossierIds.set(d.key, newId());
  for (const s of pkg.searches) conv.searchIds.set(s.key, newId());
  if (pkg.investigation) conv.investigationId = newId();
  for (const d of pkg.dossiers) conv.dossier(d);
  if (pkg.investigation) conv.investigation(pkg.investigation);
}

export async function previewPackage(deps: Deps, userId: string, pkg: ExportPackage): Promise<ImportPlan> {
  validateContent(pkg);
  const m = await matches(deps, userId, pkg);
  const existing = (uid: string | undefined, map: Map<string, { id: string; title: string }>) => {
    const x = uid ? map.get(uid) : undefined;
    return x ? { id: x.id, title: x.title } : null;
  };
  const inv = pkg.investigation;
  const removedArchives: ImportPreview['removedArchives'] = [];
  for (const d of pkg.dossiers) {
    const found = d.uid ? m.dossiers.get(d.uid) : undefined;
    const current = found && await deps.dossiers.get(found.id);
    if (current) removedArchives.push(...lostArchives(current, d).map((a) => ({ title: found.title, ...a })));
  }
  const preview: ImportPreview = {
    root: { type: pkg.meta.root.type, title: pkg.meta.root.title },
    author: pkg.meta.author,
    note: pkg.meta.note,
    exportedAt: pkg.meta.exportedAt,
    editable: pkg.meta.options.editable,
    passwordProtected: pkg.meta.passwordProtected,
    dossiers: pkg.dossiers.map((d) => ({ title: d.title, kind: d.kind, existing: existing(d.uid, m.dossiers) })),
    investigation: inv
      ? {
          title: inv.title, nodes: inv.nodes.length, facts: inv.facts.length, hypotheses: inv.hypotheses.length,
          existing: m.investigation ? { id: m.investigation.id, title: m.investigation.title } : null,
        }
      : null,
    relations: pkg.relations.length,
    searches: pkg.searches.length,
    media: pkg.media.size, removedArchives,
    mediaBytes: [...pkg.media.values()].reduce((n, m) => n + m.bytes.length, 0),
  };
  return { preview, versions: versions(m) };
}

/** Пишет файл в базу; возвращает корневой объект (на него переходит интерфейс). */
export async function applyPackage(deps: Deps, userId: string, pkg: ExportPackage, plan: Pick<ImportPlan, 'versions'>, uploadId?: string) {
  const staged: StoredMedia[] = [];
  const gone: StoredArchiveFile[] = [];
  const scope = {
    kind: 'import' as const, ownerId: userId,
    dossiers: pkg.dossiers.flatMap((d) => d.uid ?? []),
    investigations: pkg.investigation?.uid ? [pkg.investigation.uid] : [],
  };
  let result: Awaited<ReturnType<typeof writePackage>>;
  try {
    // Устаревший план — отказ сразу, до записи файлов; окончательная сверка — в транзакции.
    if (versions(await matches(deps, userId, pkg)) !== plan.versions) throw new VersionConflict(0);
    const media = await storePackageMedia(deps, userId, pkg, staged);
    result = await deps.atomic(scope, async (tx) => {
      const m = await matches(tx, userId, pkg);
      if (versions(m) !== plan.versions) throw new VersionConflict(0);
      const receipt = await writePackage(tx, userId, pkg, m, media, gone);
      if (uploadId) {
        if (!tx.uploads) throw new Error('Missing transactional uploads');
        await tx.uploads.complete(userId, uploadId, plan.versions, receipt);
      }
      return receipt;
    });
  } catch (e) {
    // При неопределённом исходе нельзя удалять файлы потенциально успешного импорта.
    if (!(e instanceof CommitUnknown)) {
      await dropStored(deps, staged.map((f) => f.id)).catch((err) => console.warn('import: cleanup failed', err));
    }
    throw e;
  }
  await finishDeletes(deps, gone);
  return result;
}

/**
 * Большие медиафайлы пакета — в хранилище сервера до транзакции: внутри неё блокировка хранилища держалась бы до конца
 * импорта, и все остальные сохранения файлов ждали бы её. Ключ — досье в файле.
 */
async function storePackageMedia(deps: Deps, userId: string, pkg: ExportPackage, staged: StoredMedia[]) {
  const conv = new Converter(pkg);
  for (const d of pkg.dossiers) conv.dossierIds.set(d.key, newId());
  const out = new Map<string, Map<number, StoredMedia>>();
  for (const d of pkg.dossiers) {
    if (d.cover || d.items.some((i) => i.type === 'media' || i.type === 'link')) out.set(d.key, await offloadDossierMedia(deps, userId, conv.dossier(d), staged));
  }
  return out;
}

async function writePackage(
  deps: Deps, userId: string, pkg: ExportPackage, m: Matches, media: Map<string, Map<number, StoredMedia>>, gone: StoredArchiveFile[],
): Promise<{ type: 'dossier' | 'investigation'; id: string }> {
  const conv = new Converter(pkg);

  // Теги — по тексту из словаря пользователя.
  const dict = new Map((await deps.tags.list(userId)).map((t) => [t.text, t.id]));
  const tagIds = async (tags: { text: string; color: string }[]): Promise<string[]> => {
    const ids: string[] = [];
    for (const t of tags) {
      const text = TagText.safeParse(t.text);
      if (!text.success) continue;
      let id = dict.get(text.data);
      if (!id) {
        const color = TagColor.safeParse(t.color);
        try {
          id = (await deps.tags.create(userId, text.data, color.success ? color.data : DEFAULT_TAG_COLOR)).id;
        } catch (e) {
          if (!(e instanceof Conflict)) throw e;
          id = (await deps.tags.list(userId)).find((x) => x.text === text.data)?.id;
        }
        if (id) dict.set(text.data, id);
      }
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  };

  for (const s of pkg.searches) {
    const { key: _k, ...job } = s;
    // Незавершённую задачу опрашивать некому — в снимке она «не завершена».
    const done = job.state === 'running' ? { state: 'failed' as const, error: 'Поиск не был завершён на момент экспорта' } : {};
    conv.searchIds.set(s.key, await deps.searches.importSnapshot(userId, { ...job, startedAt: createdAt(job.startedAt), result: job.result ?? null, ...done }));
  }

  // Досье: сначала id всех (на них ссылаются тексты, участники групп, узлы графа), потом содержимое.
  const overwritten = new Set<string>();
  const inFile = new Set<string>();
  for (const d of pkg.dossiers) {
    const found = d.uid ? m.dossiers.get(d.uid) : undefined;
    if (found) overwritten.add(found.id);
    const id = found?.id ?? (await deps.dossiers.create({ ownerId: userId, kind: d.kind, title: d.title, summaryMd: '', uid: d.uid })).id;
    conv.dossierIds.set(d.key, id);
    inFile.add(id);
  }
  const inv = pkg.investigation;
  if (inv) {
    conv.investigationId = m.investigation?.id
      ?? (await deps.investigations.create({ ownerId: userId, title: inv.title, descriptionMd: '', uid: inv.uid })).id;
  }
  /** Снимки поиска из прежнего содержимого перезаписанных досье. */
  const snapshots: string[] = [];
  for (const d of pkg.dossiers) {
    const dossierId = conv.dossierIds.get(d.key)!;
    const { tags, ...fromFile } = conv.dossier(d);
    let converted = fromFile;
    // Только файлы прежних элементов, без незаконченных загрузок и параллельных сохранений.
    if (overwritten.has(dossierId)) {
      const previous = await deps.dossiers.get(dossierId);
      const merged = previous && keepDossier(previous, fromFile, d, inFile);
      if (merged) converted = merged.content;
      snapshots.push(...previous?.items.flatMap((i) => (i.type === 'snapshot' ? [i.searchId] : [])) ?? []);
      const ids = previous?.items.flatMap((i) => {
        if (merged?.kept.has(i.id)) return [];
        if (i.type === 'link') return (i.archives ?? []).flatMap((a) => a.files.flatMap((f) => f.storeId ?? []));
        if (i.type === 'media') return serverMediaRef(i.url)?.fileId ?? [];
        return [];
      }) ?? [];
      const own = new Set((await deps.archiveStore.byDossier(dossierId)).filter((f) => f.itemId).map((f) => f.id));
      if (ids.length) gone.push(...await deps.archiveStore.markDeleting(ids.filter((id) => own.has(id))));
    }
    const files = media.get(d.key) ?? new Map<number, StoredMedia>();
    const content = withStoredMedia(dossierId, converted, files);
    await deps.dossiers.replaceContent(dossierId, { ...content, tagIds: await tagIds(tags) }, userId);
    for (const [n, f] of files) await deps.archiveStore.adopt(f.id, userId, content.items[n]!.id, dossierId);
  }
  if (snapshots.length) await deps.searches.release(snapshots);

  // Связи между персонами файла: у перезаписанных досье прежние заменяются файловыми.
  for (const r of m.relations) await deps.relations.remove(r.id);
  const persons = new Set(pkg.dossiers.filter((d) => d.kind === 'person').map((d) => d.key));
  let types = await deps.relations.listTypes(userId);
  for (const r of pkg.relations) {
    const from = conv.dossierIds.get(r.from);
    const to = conv.dossierIds.get(r.to);
    const text = normalizeRelationText(r.type);
    if (!from || !to || from === to || !persons.has(r.from) || !persons.has(r.to) || !text || text.length > 64) continue;
    let type = types.find((t) => t.text === text);
    if (!type) {
      try {
        type = await deps.relations.createType(userId, text);
      } catch (e) {
        if (!(e instanceof Conflict)) throw e;
        types = await deps.relations.listTypes(userId);
        type = types.find((t) => t.text === text);
      }
      if (!type) continue;
      types = [...types, type];
    }
    await deps.relations.add({ dossierId: from, otherId: to, typeId: type.id, note: r.fromNote?.slice(0, 500) || null, otherNote: r.toNote?.slice(0, 500) || null }, userId);
  }

  if (inv) {
    const id = conv.investigationId!;
    const { tags, ...fromFile } = conv.investigation(inv);
    const previous = m.investigation && await deps.investigations.get(id);
    const content = previous ? keepInvestigation(previous, fromFile) : fromFile;
    await deps.investigations.replaceContent(id, { ...content, tagIds: await tagIds(tags) }, userId);
    return { type: 'investigation', id };
  }
  return { type: 'dossier', id: conv.dossierIds.get(pkg.meta.root.key)! };
}

/**
 * Дата из файла в виде, который примет база. Файл — чужие данные: Date разбирает и то, что PostgreSQL отвергнет
 * («1 Jan 2020», 31 февраля). null — не дата.
 */
function isoDate(v: string): string | null {
  const t = Date.parse(v);
  return Number.isFinite(t) && t > -62_135_600_000_000 && t < 253_402_300_800_000 ? new Date(t).toISOString() : null;
}
/** Время создания записи или запуска поиска: нечитаемое — время импорта. */
const createdAt = (v: string) => isoDate(v) ?? new Date().toISOString();

/** Перевод из формата файла в объекты базы: ключи файла → id, файлы изображений → data URL. */
class Converter {
  dossierIds = new Map<string, string>();
  searchIds = new Map<string, string>();
  /** id расследования из файла — для ссылок ft:i1 в текстах; задаётся до преобразования досье. */
  investigationId: string | null = null;

  /** probe — только проверка: ссылки на картинки сверяются с пакетом, но в data URL не кодируются. */
  private referencedBytes = 0;
  constructor(private pkg: ExportPackage, private opts: { probe?: boolean } = {}) {}

  private image(img: ExportImage): string {
    if ('url' in img) {
      if (serverMediaRef(img.url)) throw new ImportError('BAD_FILE');
      return img.url;
    }
    const m = this.pkg.media.get(img.file);
    if (!m) throw new ImportError('BAD_FILE', `нет ${img.file}`);
    if (!/^(image\/[\w.+-]+|application\/pdf)$/i.test(m.mime)) throw new ImportError('BAD_FILE');
    this.referencedBytes += m.bytes.length;
    if (this.referencedBytes > MAX_UNPACKED) throw new ImportError('FILE_TOO_LARGE');
    return `data:${m.mime};base64,${this.opts.probe ? '' : Buffer.from(m.bytes).toString('base64')}`;
  }

  /** [@Имя](ft:d1) → [@Имя](/dossiers/<id>); ссылка на то, чего нет в файле, — просто текст. */
  private markdown(md: string): string {
    const prefix = EXPORT_LINK_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return replaceLinks(md, new RegExp(`\\]\\(${prefix}([a-z]+\\d+)\\)`, 'g'), ([key]) => {
      const d = this.dossierIds.get(key!);
      if (d) return `/dossiers/${d}`;
      return this.investigationId && key === this.pkg.investigation?.key ? `/investigations/${this.investigationId}` : null;
    });
  }

  private source(s: Source): Source {
    if (s.kind !== 'search') return s;
    const { ref, ...rest } = s;
    const id = ref ? this.searchIds.get(ref) : undefined;
    return id ? { ...rest, ref: id } : rest;
  }

  private parse<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
    const r = schema.safeParse(value);
    if (!r.success) {
      const i = r.error.issues[0];
      throw new ImportError('BAD_FILE', `${where}: ${i ? `${i.path.join('.')} ${i.message}` : 'неверные данные'}`);
    }
    return r.data;
  }

  private item(i: ExportDossierItem, position: number, where: string): DossierItem {
    const base = { id: newId(), position, createdAt: createdAt(i.createdAt), ...(i.source ? { source: this.source(i.source) } : {}) };
    let value: unknown;
    switch (i.type) {
      case 'media': {
        const { image, thumb, source: _s, createdAt: _c, ...rest } = i;
        // mediaId выдаёт хранилище при записи (запись media по содержимому картинки).
        value = { ...rest, ...base, mediaId: 'import', url: this.image(image), ...(thumb ? { thumbUrl: this.image(thumb) } : {}) };
        break;
      }
      case 'snapshot': {
        const { search, source: _s, createdAt: _c, ...rest } = i;
        // Снимок не вошёл в файл (был чужим) — элемент остаётся описанием поиска без ответа шлюза.
        value = { ...rest, ...base, searchId: (search && this.searchIds.get(search)) || 'none' };
        break;
      }
      case 'link': {
        const { shots, source: _s, createdAt: _c, ...rest } = i;
        value = { ...rest, ...base, ...(shots?.length ? { shots: shots.map((s) => ({ url: this.image(s.image), at: s.at })) } : {}) };
        break;
      }
      case 'note':
        value = { ...i, ...base, markdown: this.markdown(i.markdown) };
        break;
      default:
        value = { ...i, ...base };
    }
    return this.parse(DossierItem, value, where);
  }

  dossier(d: ExportDossier): Omit<DossierContent, 'tagIds'> & { tags: ExportDossier['tags'] } {
    const where = `досье «${d.title}»`;
    const head = this.parse(
      Dossier.pick({ kind: true, title: true, summaryMd: true }),
      { kind: d.kind, title: d.title, summaryMd: this.markdown(d.summaryMd) },
      where,
    );
    return {
      ...head,
      tags: d.tags,
      memberIds: d.kind === 'group' ? d.members.flatMap((k) => this.dossierIds.get(k) ?? []) : [],
      items: d.items.map((i, n) => this.item(i, n, where)),
      coverMediaUrl: d.cover ? this.image(d.cover) : null,
    };
  }

  investigation(inv: ExportInvestigation): Omit<InvestigationContent, 'tagIds'> & { tags: ExportInvestigation['tags'] } {
    const where = `расследование «${inv.title}»`;
    const ids = (list: { key: string }[]) => new Map(list.map((x) => [x.key, newId()]));
    const nodes = ids(inv.nodes);
    const facts = ids(inv.facts);
    const pick = (map: Map<string, string>, keys: string[]) => keys.flatMap((k) => map.get(k) ?? []);
    const head = this.parse(
      Investigation.pick({ title: true, descriptionMd: true }),
      { title: inv.title, descriptionMd: this.markdown(inv.descriptionMd) },
      where,
    );
    if (inv.nodes.length > 2000 || inv.edges.length > 5000) throw new ImportError('BAD_FILE', `${where}: слишком большой граф`);
    // Внутренний граф: контейнер — только узел верхнего уровня этого же файла; иначе узел поднимается наверх.
    const topKeys = new Set(inv.nodes.filter((n) => !n.parent).map((n) => n.key));
    const graphNodes = inv.nodes.map((n) => this.parse(GraphNode, {
      id: nodes.get(n.key), type: n.type, label: n.label, dossierId: (n.dossier && this.dossierIds.get(n.dossier)) || null,
      parentId: (n.parent && topKeys.has(n.parent) && nodes.get(n.parent)) || null,
      props: n.props, position: n.position,
    }, where));
    return {
      ...head,
      tags: inv.tags,
      nodes: graphNodes,
      edges: sameLevelEdges(graphNodes, inv.edges.flatMap((e) => {
        const source = nodes.get(e.source);
        const target = nodes.get(e.target);
        if (!source || !target) return [];
        return [this.parse(GraphEdge, {
          id: newId(), source, target, relation: e.relation, label: e.label, credibility: e.credibility, factIds: pick(facts, e.facts),
          ...withEdgeSides({ sourceSide: e.sourceSide, targetSide: e.targetSide }),
        }, where)];
      })),
      facts: inv.facts.map((f) => this.parse(Fact, {
        id: facts.get(f.key), textMd: this.markdown(f.textMd), occurredAt: f.occurredAt && (isoDate(f.occurredAt) ?? f.occurredAt), sources: f.sources.map((s) => this.source(s)),
        nodeIds: pick(nodes, f.nodes), createdAt: createdAt(f.createdAt),
      }, where)),
      hypotheses: inv.hypotheses.map((h) => this.parse(Hypothesis, {
        id: newId(), title: h.title, textMd: this.markdown(h.textMd), status: h.status,
        evidence: h.evidence.flatMap((e) => (facts.has(e.fact) ? [{ factId: facts.get(e.fact)!, stance: e.stance }] : [])),
        args: (h.args ?? []).map((a) => ({ id: newId(), stance: a.stance, textMd: this.markdown(a.textMd), createdAt: createdAt(a.createdAt) })),
        createdAt: createdAt(h.createdAt),
      }, where)),
    };
  }
}
