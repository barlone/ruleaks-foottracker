import {
  guestMediaUrl, publicMediaUrl, publicPath,
  type DataList, type Dossier, type DossierItem, type Investigation, type Source, type Tag,
} from '@ft/shared';
import { replaceLinks } from '../export/links.ts';
import type { Deps, DossierHead } from '../ports.ts';

// Публичные страницы (/p/<токен>): что из досье, расследования или списка видит любой человек без входа. Доступ даёт
// только токен; id — нет (authz.ts). Наружу не уходит то, что нужно лишь работе внутри сайта или раскрывает третьих лиц:
//   • владелец, список доступа, uid, владельцы тегов;
//   • снимки поиска (в них — ответы шлюза целиком) и архивы страниц (файлы лежат на дисках и компьютерах людей);
//   • псевдоним и примечание источника HUMINT, id снимков поиска в источниках — остаются вид и оценка источника;
//   • другие досье (участники группы, связи, узлы графа, упоминания в тексте) — кроме публичных досье того же
//     владельца: они показаны названием и открываются по своей ссылке. Чужое публичное досье не раскрывается —
//     его ссылку владелец давал не читателям этого объекта.

export type PublicObject =
  | { kind: 'dossier'; obj: Dossier }
  | { kind: 'investigation'; obj: Investigation }
  | { kind: 'list'; obj: DataList };

/** Объект по токену публичной ссылки; null — ссылки нет или её закрыли. */
export async function findPublic(deps: Deps, token: string): Promise<PublicObject | null> {
  const [dossierId, investigationId, listId] = await Promise.all([
    deps.dossiers.findPublic(token), deps.investigations.findPublic(token), deps.lists.findPublic(token),
  ]);
  // Между поиском и чтением доступ могли закрыть: решает прочитанный объект.
  const live = <T extends { visibility: string; publicToken: string | null }>(x: T | null) => (x?.visibility === 'public' && x.publicToken === token ? x : null);
  if (dossierId) {
    const obj = live(await deps.dossiers.get(dossierId));
    return obj && { kind: 'dossier', obj };
  }
  if (investigationId) {
    const obj = live(await deps.investigations.get(investigationId));
    return obj && { kind: 'investigation', obj };
  }
  if (listId) {
    const obj = live(await deps.lists.get(listId));
    return obj && { kind: 'list', obj };
  }
  return null;
}

/** Досье, которые можно показать на публичной странице объекта этого владельца. */
export const linkableFrom = (ownerId: string) => (h: DossierHead) => h.ownerId === ownerId && h.visibility === 'public' && !!h.publicToken;

const publicTags = (tags: Tag[]): Tag[] => tags.map((t) => ({ ...t, ownerId: '' }));

function publicSource(s: Source): Source {
  if (s.kind === 'humint') return { kind: s.kind, reliability: s.reliability, credibility: s.credibility, capturedAt: s.capturedAt };
  // Ссылки на внутреннее: id снимка поиска, номер файла в хранилище сканов и фото.
  if (s.kind === 'search' || (s.kind === 'document' && /^(scanstore|photostore):/.test(s.ref ?? ''))) {
    const { ref: _ref, ...rest } = s;
    return rest;
  }
  return s;
}

function publicItem(i: DossierItem): DossierItem[] {
  if (i.type === 'snapshot') return [];
  const item = i.source ? { ...i, source: publicSource(i.source) } : i;
  if (item.type !== 'link') return [item];
  const { archives: _archives, ...link } = item;
  return [link];
}

/** Свойства объекта, которые за пределы сайта не уходят. */
const hidden = { ownerId: '', shares: [], publicToken: null };

/** Досье для публичного чтения; id участников ещё на месте — их проверяет тот, кто показывает (страница или PDF). */
export const publicDossier = (d: Dossier): Dossier => ({ ...d, ...hidden, uid: '', tags: publicTags(d.tags), items: d.items.flatMap(publicItem) });

export const publicInvestigation = (inv: Investigation): Investigation => ({
  ...inv, ...hidden, uid: '', tags: publicTags(inv.tags),
  facts: inv.facts.map((f) => ({ ...f, sources: f.sources.map(publicSource) })),
});

export const publicList = (l: DataList): DataList => ({ ...l, ...hidden, tags: publicTags(l.tags) });

const LINK_RE = /\]\(\/(dossiers|investigations|lists)\/([^)\s/?#]+)\)/g;

/** Шапки досье, на которые с этой страницы можно сослаться: упомянутые в текстах и связанные. */
async function linkable(deps: Deps, ownerId: string, texts: string[], ids: string[]): Promise<Map<string, DossierHead>> {
  const mentioned = texts.flatMap((md) => [...md.matchAll(LINK_RE)].flatMap((m) => (m[1] === 'dossiers' ? [m[2]!] : [])));
  const heads = await deps.dossiers.heads([...new Set([...ids, ...mentioned])]);
  return new Map(heads.filter(linkableFrom(ownerId)).map((h) => [h.id, h]));
}

/** [@Имя](/dossiers/<id>) → ссылка на публичную страницу этого досье, а если её нет — просто текст. */
const linker = (heads: Map<string, DossierHead>) => (md: string) =>
  replaceLinks(md, LINK_RE, ([kind, id]) => {
    const token = kind === 'dossiers' ? heads.get(id!)?.publicToken : null;
    return token ? publicPath(token) : null;
  });

const cover = (h: DossierHead) => (h.coverMediaUrl ? publicMediaUrl(h.coverMediaUrl, h.publicToken!) : null);
const card = (h: DossierHead) => ({ token: h.publicToken!, title: h.title, coverMediaUrl: cover(h) });

async function dossierPage(deps: Deps, stored: Dossier, media: (url: string) => string) {
  const d = publicDossier(stored);
  const rels = stored.kind === 'person' ? await deps.relations.list(stored.id) : [];
  const otherOf = (r: (typeof rels)[number]) => (r.fromId === stored.id ? r.toId : r.fromId);
  const texts = [d.summaryMd, ...d.items.flatMap((i) => (i.type === 'note' ? [i.markdown] : []))];
  const heads = await linkable(deps, stored.ownerId, texts, [...d.memberIds, ...rels.map(otherOf)]);
  const md = linker(heads);
  // Предопределённые типы связей страница переводит, свои — текст владельца.
  const predefined = new Set(rels.length ? (await deps.relations.listTypes(stored.ownerId)).filter((x) => x.ownerId === null).map((x) => x.id) : []);
  return {
    kind: 'dossier' as const,
    dossier: {
      ...d,
      memberIds: [],
      summaryMd: md(d.summaryMd),
      coverMediaUrl: d.coverMediaUrl && media(d.coverMediaUrl),
      items: d.items.map((i): DossierItem =>
        i.type === 'note' ? { ...i, markdown: md(i.markdown) } : i.type === 'media' ? { ...i, url: media(i.url) } : i),
    },
    members: d.memberIds.flatMap((id) => (heads.has(id) ? [card(heads.get(id)!)] : [])),
    relations: rels.flatMap((r) => {
      const other = heads.get(otherOf(r));
      if (!other) return [];
      return [{ id: r.id, typeText: r.typeText, predefined: predefined.has(r.typeId), note: r.fromId === stored.id ? r.fromNote : r.toNote, other: card(other) }];
    }),
  };
}

async function investigationPage(deps: Deps, stored: Investigation) {
  const inv = publicInvestigation(stored);
  const texts = [inv.descriptionMd, ...inv.facts.map((f) => f.textMd), ...inv.hypotheses.flatMap((h) => [h.textMd, ...h.args.map((a) => a.textMd)])];
  const heads = await linkable(deps, stored.ownerId, texts, inv.nodes.flatMap((n) => (n.dossierId ? [n.dossierId] : [])));
  const md = linker(heads);
  const nodes = inv.nodes.map((n) => ({ ...n, dossierId: n.dossierId && heads.has(n.dossierId) ? n.dossierId : null }));
  return {
    kind: 'investigation' as const,
    investigation: {
      ...inv,
      descriptionMd: md(inv.descriptionMd),
      nodes,
      facts: inv.facts.map((f) => ({ ...f, textMd: md(f.textMd) })),
      hypotheses: inv.hypotheses.map((h) => ({ ...h, textMd: md(h.textMd), args: h.args.map((a) => ({ ...a, textMd: md(a.textMd) })) })),
      role: 'viewer' as const,
    },
    /** Досье узлов графа: id → публичная страница и обложка. */
    dossiers: Object.fromEntries(nodes.flatMap((n) => (n.dossierId ? [[n.dossierId, card(heads.get(n.dossierId)!)]] : []))),
  };
}

async function listPage(deps: Deps, stored: DataList) {
  const l = publicList(stored);
  const md = linker(await linkable(deps, stored.ownerId, [l.descriptionMd], []));
  return { kind: 'list' as const, list: { ...l, descriptionMd: md(l.descriptionMd), role: 'viewer' as const } };
}

/** Содержимое публичной страницы. */
export const publicPage = (deps: Deps, found: PublicObject, token: string) => page(deps, found, (url) => publicMediaUrl(url, token));

/** Страница гостя (guest/access.ts): то же урезанное содержимое, файлы — по коду гостевого доступа. */
export const guestPage = (deps: Deps, found: PublicObject, code: string) => page(deps, found, (url) => guestMediaUrl(url, code));

function page(deps: Deps, found: PublicObject, media: (url: string) => string) {
  if (found.kind === 'dossier') return dossierPage(deps, found.obj, media);
  if (found.kind === 'investigation') return investigationPage(deps, found.obj);
  return listPage(deps, found.obj);
}
