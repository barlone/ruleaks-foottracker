import { isDeepStrictEqual } from 'node:util';
import { VersionConflict, type Deps, type WriteScope } from '../../ports.ts';

// Изолированная копия состояния только участвующих репозиториев демо-режима.
// Не публикуем её при ошибке или конкурирующей записи. Ссылки на другие репозитории сохраняются.
export async function memoryAtomic<T>(this: Deps, scope: WriteScope, work: (d: Deps) => Promise<T>): Promise<T> {
  const keys = scope.kind === 'lists' ? (scope.enqueue ? ['lists', 'tasks'] as const : ['lists'] as const)
    : scope.kind === 'search' ? ['searches'] as const
    : scope.kind === 'item' ? ['dossiers', 'archiveStore'] as const
    : ['tags', 'dossiers', 'investigations', 'relations', 'searches', 'archiveStore'] as const;
  const staged = { ...this };
  const changes: { live: object; copy: object; before: object }[] = [];
  const data = (repo: object) => Object.fromEntries(Object.entries(repo).filter(([, value]) =>
    Array.isArray(value) || value instanceof Map || value instanceof Set || (value && Object.getPrototypeOf(value) === Object.prototype)));
  for (const key of keys) {
    const live = this[key];
    const before = structuredClone(data(live));
    const copy = Object.assign(Object.create(Object.getPrototypeOf(live)), live, structuredClone(before));
    if ('tags' in copy) copy.tags = staged.tags;
    staged[key] = copy;
    changes.push({ live, copy, before });
  }
  const result = await work(staged);
  for (const { live, before } of changes) {
    if (!isDeepStrictEqual(data(live), before)) throw new VersionConflict(0);
  }
  for (const { live, copy } of changes) Object.assign(live, data(copy));
  return result;
}
