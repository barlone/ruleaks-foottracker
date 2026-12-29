import { z } from 'zod';
import { LoginLinkFields } from './loginLink.ts';
import { serverMediaRef } from './media.ts';
import { PUBLIC_MEDIA_RE } from './publicLink.ts';

// Гостевой доступ: досье, расследование или список открыты одному человеку без учётной записи — по его Telegram ID.
// Владелец передаёт ему ссылку в бота (guestBotLink). Сама она ничего не открывает: бот сверяет Telegram ID того, кто
// её нажал, и только своему даёт одноразовую подписанную ссылку на страницу /g/<код> (сервер — guest/link.ts).

export const GuestKind = z.enum(['dossier', 'investigation', 'list']);
export type GuestKind = z.infer<typeof GuestKind>;

/** Код гостевого доступа: 192 случайных бита, base64url. */
export const GuestCode = z.string().regex(/^[\w-]{32}$/);

/** На сколько дней открыть доступ. */
export const GUEST_DAYS = [1, 7, 30, 90] as const;
export const GUEST_DEFAULT_DAYS = 7;
export const GuestDays = z.union(GUEST_DAYS.map((d) => z.literal(d)));
/** Больше гостей у одного объекта не бывает. */
export const GUEST_MAX = 50;

/** Гость объекта — как его видит владелец. */
export interface GuestGrant {
  id: string;
  tgId: string;
  code: string;
  /** Имя в Telegram; известно после первого открытия. */
  name: string | null;
  createdAt: string;
  expiresAt: string;
  /** Когда гость последний раз открывал страницу. */
  openedAt: string | null;
}

/** Страница гостя на сайте. */
export const guestPath = (code: string) => `/g/${code}`;
/** Ссылка в бота — её владелец передаёт гостю. Параметр start у Telegram — до 64 знаков [A-Za-z0-9_-]. */
export const guestBotLink = (botUsername: string, code: string) => `https://t.me/${botUsername}?start=g_${code}`;

/** Подписанные ботом параметры страницы гостя. */
export const GuestLink = LoginLinkFields.extend({ code: GuestCode });
export type GuestLink = z.infer<typeof GuestLink>;

/** Маршрут медиафайлов гостевого досье из хранилища сервера: GET <путь>/<код>/<файл>. */
export const GUEST_MEDIA_PATH = '/user-files/guest';
const GUEST_MEDIA_RE = /^\/user-files\/guest\/[\w-]{32}\/[\w-]{1,64}$/;

/** Адрес медиафайла для страницы гостя: файл хранилища сервера — через код, остальные адреса — как есть. */
export function guestMediaUrl(url: string, code: string): string {
  const ref = serverMediaRef(url);
  return ref ? `${GUEST_MEDIA_PATH}/${code}/${ref.fileId}` : url;
}

/** Файл отдаёт сервер сайта: из досье, с публичной страницы или со страницы гостя. В досье хранится только первый вид. */
export const isServerFileUrl = (url: string) => serverMediaRef(url) !== null || PUBLIC_MEDIA_RE.test(url) || GUEST_MEDIA_RE.test(url);
