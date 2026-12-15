import { tgTimeToIso, type TgComment, type TgGroup, type TgUser } from '@ft/shared';
import { t } from '../../lib/i18n.ts';
import type { PendingPost } from './AddToDossierDialog.tsx';

/** Ключ комментария: msg_id уникален только внутри группы. */
export const ckey = (c: TgComment) => `${c.grp_id}:${c.msg_id}`;

/**
 * Сообщение из поиска → пост досье. reaction — режим «Реакции» (сообщения, на которые персона реагировала);
 * author — для чужих сообщений (ответы персоне, полнотекстовый поиск).
 */
export function commentToPost(c: TgComment, group: TgGroup | undefined, opts: { reaction?: boolean; author?: TgUser } = {}): PendingPost {
  const kind = opts.reaction ? 'reaction' : c.r2msg_id || c.r2text ? 'reply' : 'comment';
  const a = opts.author;
  const author = a ? [a.names?.[0], a.niks?.[0] && `@${a.niks[0]}`, `ID ${a.id}`].filter(Boolean).join(' · ') : undefined;
  return {
    kind,
    platform: 'telegram',
    place: group?.name ?? t('группа {id}', { id: c.grp_id }),
    url: c.url || undefined,
    at: tgTimeToIso(opts.reaction ? c.likes?.[0]?.at ?? c.dt : c.dt),
    text: c.text,
    replyTo: c.r2text || undefined,
    emoji: opts.reaction ? c.likes?.map((l) => l.emoji).join(' ') || undefined : undefined,
    author,
    extId: `tg:${c.grp_id}:${c.msg_id}:${kind}${a ? `:${a.id}` : ''}`,
  };
}

/** Текст для сравнения в фильтре: без регистра, «ё» = «е». */
export const foldText = (s: string) => s.toLowerCase().replaceAll('ё', 'е'); // i18n-ignore

/** Сообщения от самых свежих к самым старым; без распознанной даты — в конце. */
export function newestFirst(comments: TgComment[]): TgComment[] {
  return comments
    .map((c) => ({ c, at: tgTimeToIso(c.dt) ?? '' }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.c.msg_id - a.c.msg_id))
    .map((x) => x.c);
}

/** Время самого раннего и самого позднего сообщения (ISO, UTC); null — дат нет. */
export function commentsPeriod(comments: TgComment[]): [string, string] | null {
  let from = '';
  let to = '';
  for (const c of comments) {
    const at = tgTimeToIso(c.dt);
    if (!at) continue;
    if (!from || at < from) from = at;
    if (at > to) to = at;
  }
  return from ? [from, to] : null;
}
