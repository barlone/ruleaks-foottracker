import { LEAK_FIELDS, type DossierItem } from '@ft/shared';

// Порядок показа атрибутов досье: страница досье и его публичная страница.

type Attribute = Extract<DossierItem, { type: 'attribute' }>;

/** Порядок атрибутов по важности; остальные поля — после ссылок в порядке LEAK_FIELDS, свои — перед «Прочим». */
const ATTR_ORDER: string[] = ['names', 'bdays', 'inns', 'pasps', 'forpasps', 'snilss', 'phones', 'emails', 'addrs', 'weblinks'];
const attrRank = (key: string) => {
  if (key === 'infos') return 1000;
  const i = ATTR_ORDER.indexOf(key);
  if (i >= 0) return i;
  const j = Object.keys(LEAK_FIELDS).indexOf(key);
  return j >= 0 ? 100 + j : 900;
};
/** Стабильная сортировка: внутри одного типа атрибуты остаются в порядке добавления. */
const sortAttributes = (list: Attribute[]) => list.map((a, i) => ({ a, i })).sort((x, y) => attrRank(x.a.key) - attrRank(y.a.key) || x.i - y.i).map((x) => x.a);
/**
 * Порядок показа атрибутов. Сервер отдаёт элементы по position; пока пользователь ничего не переставлял, позиции
 * атрибутов идут в порядке их создания — тогда действует порядок по важности. Перестановка мышкой записывает в
 * position новый порядок (reorderItems), и с этого момента он и показывается; новый атрибут встаёт в конец.
 */
export function orderAttributes(list: Attribute[]): Attribute[] {
  const byCreated = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.position - b.position);
  const custom = list.some((a, i) => a.id !== byCreated[i]!.id);
  return custom ? list : sortAttributes(list);
}

/** Подчинённый ли атрибут: родитель должен быть в списке (у удалённого родителя связь снята сервером, но на всякий случай). */
export const parentOf = (a: Attribute, byId: Map<string, Attribute>) => (a.parentId && byId.has(a.parentId) ? a.parentId : undefined);

/** Связанные пары: подчинённые атрибуты идут сразу под родителем, в своём порядке. */
export function groupAttributes(ids: string[], byId: Map<string, Attribute>): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (parentOf(byId.get(id)!, byId)) continue;
    out.push(id, ...ids.filter((x) => parentOf(byId.get(x)!, byId) === id));
  }
  return out;
}
