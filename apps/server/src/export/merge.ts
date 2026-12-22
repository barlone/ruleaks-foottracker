import { itemIdentity, type Dossier, type DossierItem, type ExportDossier, type Investigation } from '@ft/shared';
import type { DossierContent, InvestigationContent } from '../ports.ts';
import { replaceLinks } from './links.ts';

// Перезапись объекта файлом импорта. Файл несёт не всё: архивов страниц, цветов, пар атрибутов и вида заметок в нём нет,
// ссылки на досье вне файла в текстах — простой текст, участники группы — только вошедшие. Раз файл об этом ничего не
// говорит, прежнее остаётся у тех элементов, которые в файле есть. Элементы, которых в файле нет, удаляются.

type Of<T extends DossierItem['type']> = Extract<DossierItem, { type: T }>;

/** Конец внутренней ссылки — тот же, что убирает экспорт (build.ts). Начало ищет replaceLinks: время линейное, тексты файла чужие. */
const LINK_TAIL = /\]\(\/(?:dossiers|investigations)\/[^)\s/?#]+\)/g;
const plain = (md: string) => replaceLinks(md, LINK_TAIL, () => null);
const links = (md: string) => md.match(LINK_TAIL)?.length ?? 0;

/** Тексты, отличающиеся только пропавшими внутренними ссылками, — в прежнем виде. */
function textKeeper(previous: string[]) {
  const was = new Map<string, string>();
  for (const md of previous) if (links(md)) was.set(plain(md), md);
  return (md: string) => {
    const old = was.size ? was.get(plain(md)) : undefined;
    return old !== undefined && links(old) > links(md) ? old : md;
  };
}

/** Признак того же элемента; null — сопоставлять нечем. */
function matchKey(i: DossierItem): string | null {
  if (i.type === 'note') return `note:${plain(i.markdown)}`;
  if (i.type === 'media') return `media:${i.url}`;
  return itemIdentity(i);
}

/** kept — id ссылок, чьи архивы остаются. */
export function keepDossier<T extends Omit<DossierContent, 'tagIds'>>(
  previous: Dossier, next: T, file: Pick<ExportDossier, 'membersOmitted'>, inFile: ReadonlySet<string>,
): { content: T; kept: Set<string> } {
  const text = textKeeper([previous.summaryMd, ...previous.items.flatMap((i) => (i.type === 'note' ? [i.markdown] : []))]);
  const pool = new Map<string, DossierItem[]>();
  for (const i of previous.items) {
    const key = matchKey(i);
    if (!key) continue;
    const same = pool.get(key);
    if (same) same.push(i);
    else pool.set(key, [i]);
  }
  const kept = new Set<string>();
  const parents = new Map<string, string>(); // прежний id атрибута → прежний id родителя
  const ids = new Map<string, string>(); // прежний id атрибута → новый
  const nextIds = new Set(next.items.map((i) => i.id));
  const items = next.items.map((i): DossierItem => {
    const key = matchKey(i);
    const old = key ? pool.get(key)?.shift() : undefined;
    if (i.type === 'note') return { ...i, markdown: text(i.markdown), collapsed: (old as Of<'note'> | undefined)?.collapsed };
    if (!old) return i;
    if (i.type === 'link') {
      const { archives } = old as Of<'link'>;
      if (!archives?.length) return i;
      // Файлы архивов (и на сервере, и на Google Диске) привязаны к id ссылки — он остаётся прежним.
      kept.add(old.id);
      return { ...i, id: old.id, archives };
    }
    if (i.type === 'attribute') {
      const a = old as Of<'attribute'>;
      ids.set(a.id, i.id);
      if (a.parentId) parents.set(i.id, a.parentId);
      return { ...i, ...(a.color ? { color: a.color } : {}) };
    }
    if (i.type === 'media') {
      const m = old as Of<'media'>;
      return { ...i, embedUrl: i.embedUrl ?? m.embedUrl, format: i.format ?? m.format };
    }
    return i;
  }).map((i) => {
    const parentId = i.type === 'attribute' ? ids.get(parents.get(i.id) ?? '') : undefined;
    return parentId && nextIds.has(parentId) ? { ...i, parentId } as DossierItem : i;
  });
  const stays = previous.kind === 'group' && next.kind === 'group' && file.membersOmitted !== 0
    ? previous.memberIds.filter((id) => !inFile.has(id)) : [];
  return { content: { ...next, summaryMd: text(next.summaryMd), items, memberIds: [...next.memberIds, ...stays] }, kept };
}

/** Архивы ссылок, которых в файле нет: пропадут при перезаписи. */
export function lostArchives(previous: Dossier, file: ExportDossier) {
  const left = new Map<string, number>();
  for (const i of file.items) {
    const key = i.type === 'link' ? itemIdentity(i) : null;
    if (key) left.set(key, (left.get(key) ?? 0) + 1);
  }
  return previous.items.flatMap((i) => {
    if (i.type !== 'link') return [];
    const key = itemIdentity(i)!;
    const n = left.get(key) ?? 0;
    left.set(key, n - 1);
    return n > 0 ? [] : (i.archives ?? []).map((a) => ({
      url: i.url, at: a.at, files: a.files.map((f) => f.name), drive: a.files.every((f) => !f.storeId),
    }));
  });
}

export function keepInvestigation<T extends Omit<InvestigationContent, 'tagIds'>>(previous: Investigation, next: T): T {
  const text = textKeeper([
    previous.descriptionMd, ...previous.facts.map((f) => f.textMd), ...previous.hypotheses.flatMap((h) => [h.textMd, ...h.args.map((a) => a.textMd)]),
  ]);
  // Досье узла не вошло в файл (экспортирующему его не видно) — связь остаётся у того же блока.
  const nodeKey = (n: Investigation['nodes'][number]) => JSON.stringify([n.type, n.label, n.position.x, n.position.y, !n.parentId]);
  const dossiers = new Map(previous.nodes.flatMap((n) => (n.dossierId ? [[nodeKey(n), n.dossierId] as const] : [])));
  return {
    ...next,
    descriptionMd: text(next.descriptionMd),
    nodes: next.nodes.map((n) => ({ ...n, dossierId: n.dossierId ?? dossiers.get(nodeKey(n)) ?? null })),
    facts: next.facts.map((f) => ({ ...f, textMd: text(f.textMd) })),
    hypotheses: next.hypotheses.map((h) => ({ ...h, textMd: text(h.textMd), args: h.args.map((a) => ({ ...a, textMd: text(a.textMd) })) })),
  };
}
