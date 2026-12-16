import type { DossierItem, Fact, Hypothesis } from './domain.ts';

// Отпечаток содержимого: браузер присылает отпечаток того, что пользователь видел, открывая правку, а сервер сверяет его
// с тем, что лежит в базе сейчас. Версия объекта целиком для этого не годится: она растёт от любой правки рядом, и
// заметку нельзя было бы сохранить, пока коллега (или сам пользователь) добавляет атрибуты.

/** Порядок ключей не важен (jsonb его не хранит), отсутствующее и undefined — одно и то же. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** cyrb53 — не криптография: нужно только заметить чужую правку. */
function hash(s: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** Отпечаток любых данных: одинаковое содержимое — одинаковая строка. */
export const contentStamp = (v: unknown): string => hash(canonical(v));

const without = (o: object, keys: readonly string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

/** Поля элемента досье, которые правят отдельно от содержимого: вид в интерфейсе, место в списке, архивы (их ведёт сервер). */
const ITEM_ASIDE = ['position', 'collapsed', 'color', 'parentId', 'archives', 'mediaId', 'createdAt'] as const;

export const itemStamp = (i: DossierItem): string => hash(canonical(without(i, ITEM_ASIDE)));
export const factStamp = (f: Fact): string => hash(canonical(without(f, ['createdAt'])));
/** Отметки фактов (evidence) ставятся своей операцией — правке гипотезы они не мешают. */
export const hypothesisStamp = (h: Hypothesis): string => hash(canonical(without(h, ['createdAt', 'evidence'])));
