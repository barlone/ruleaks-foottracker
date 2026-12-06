import clsx from 'clsx';
import { attrGlyph, kindGlyph } from '../lib/attrGlyphs.ts';

/**
 * Глиф атрибута (как в отчётах бота) перед его названием: по полю / типу атрибута или колонки (field) либо по виду
 * поиска (kind). Неизвестный — ничего.
 */
export function AttrGlyph({ field, kind, size = 13, className }: { field?: string; kind?: string; size?: number; className?: string }) {
  const Icon = field ? attrGlyph(field) : kind ? kindGlyph(kind) : null;
  if (!Icon) return null;
  return <Icon size={size} aria-hidden className={clsx('shrink-0', className)} />;
}
