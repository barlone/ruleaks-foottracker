import type { SearchPindex, TgComment } from '@ft/shared';
import { ckey } from './tgPosts.ts';

/** Оценка комментария; null — модель его не оценила (короткий текст, фото, не уверена). */
export type PindexMark = number | null;

export const pindexMark = (p: SearchPindex, c: TgComment): PindexMark => p.marks[ckey(c)] ?? null;

/** «+2», «−1», «0». */
export const signed = (n: number, text = String(Math.abs(n))): string => (n > 0 ? `+${text}` : n < 0 ? `−${text}` : text);
