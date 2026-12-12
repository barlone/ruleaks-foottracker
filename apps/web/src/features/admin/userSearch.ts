import { useRef, useState } from 'react';
import { trpc } from '../../lib/trpc.ts';

/** Что нужно от строки таблицы, чтобы искать по ней пользователя. */
export interface SearchableUser {
  userId: string;
  tgId: string;
  displayName: string;
  username: string | null;
}

/** UUID в тексте поиска: id пользователя на сайте или выданный ему токен. */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Подходит ли пользователь под текст поиска: часть имени, никнейма (с @ или без) или Telegram ID. */
function matchesUser(u: SearchableUser, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const nick = q.replace(/^@/, '');
  return u.displayName.toLowerCase().includes(q) || (!!nick && !!u.username?.toLowerCase().includes(nick)) || u.tgId.includes(q);
}

/**
 * Поиск пользователя в таблицах раздела администратора. Имя, никнейм и Telegram ID ищутся в загруженных строках
 * на лету. UUID в поле — id пользователя, а если такого в таблице нет — выданный ему токен: он уходит на сервер
 * мутацией (не в адрес и не в кеш запросов) и в ответ не возвращается.
 */
export function useUserSearch<T extends SearchableUser>(users: readonly T[]) {
  const [query, setText] = useState('');
  const byToken = trpc.admin.userByToken.useMutation();
  const asked = useRef<string | null>(null);

  const uuid = query.match(UUID_RE)?.[0].toLowerCase() ?? null;
  const isUserId = (id: string) => users.some((u) => u.userId === id);
  const byId = uuid !== null && isUserId(uuid);
  const isToken = uuid !== null && !byId;
  /** Кому выдан введённый токен; null — в поле не токен или ответа ещё нет. */
  const tokenUsers = isToken ? byToken.data?.users ?? null : null;
  const tokenIds = tokenUsers ? new Set(tokenUsers.map((u) => u.userId)) : null;
  // Пока токен ищется (или поиск не удался) — строк нет: показывать всех под введённым токеном было бы неверно.
  const rows = uuid === null ? users.filter((u) => matchesUser(u, query))
    : byId ? users.filter((u) => u.userId === uuid)
    : users.filter((u) => tokenIds?.has(u.userId));

  const setQuery = (text: string) => {
    setText(text);
    const id = text.match(UUID_RE)?.[0].toLowerCase() ?? null;
    const token = id && !isUserId(id) ? id : null;
    if (token === asked.current) return;
    asked.current = token;
    if (token) byToken.mutate({ token });
    else byToken.reset();
  };

  return {
    query, setQuery, rows, tokenUsers,
    pending: isToken && byToken.isPending,
    error: isToken ? byToken.error : null,
    /** Поиск ничего не дал по обычной причине (не ошибка и не «токен никому не выдан» — о них свои пометки). */
    nothing: !!query.trim() && users.length > 0 && !rows.length && !(isToken && (byToken.isPending || byToken.error || tokenUsers !== null)),
  };
}
