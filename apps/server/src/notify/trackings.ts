import type { Lang } from '@ft/shared';
import type { BotNotification } from '../ports.ts';
import type { FreshCounts } from '../trackings/changes.ts';

// Уведомление через бота-компаньона о новом в «Отслеживаниях» (фоновая проверка trackings/watch.ts). Сообщение уходит
// на серверы Telegram, поэтому в нём только счётчики: кто отслеживается, видно на сайте по кнопке «Открыть».

// Тексты для Telegram (не интерфейс сайта, i18n-check код сервера не проверяет).
const TEXTS: Record<Lang, { title: string; users: string; kinds: Record<'comments' | 'likes' | 'attrs', string>; where: string; open: string }> = {
  ru: {
    title: 'Есть изменения в отслеживаниях на сайте d.s. Stalker.',
    users: 'Пользователей с изменениями',
    kinds: { comments: 'новые комментарии', likes: 'новые реакции', attrs: 'имя, ник или телефон' },
    where: 'Подробности — на сайте в разделе «Отслеживания».',
    open: 'Открыть',
  },
  uk: {
    title: 'Є зміни у відстеженнях на сайті d.s. Stalker.',
    users: 'Користувачів зі змінами',
    kinds: { comments: 'нові коментарі', likes: 'нові реакції', attrs: "ім'я, нік або телефон" },
    where: 'Подробиці — на сайті в розділі «Відстеження».',
    open: 'Відкрити',
  },
  en: {
    title: 'There are changes in your trackings on d.s. Stalker.',
    users: 'Users with changes',
    kinds: { comments: 'new comments', likes: 'new reactions', attrs: 'name, nickname or phone' },
    where: 'See the details on the site under «Trackings».',
    open: 'Open',
  },
};

export function trackingsNotification(lang: Lang, fresh: FreshCounts, siteUrl: string): BotNotification {
  const L = TEXTS[lang] ?? TEXTS.ru;
  const kinds = (['comments', 'likes', 'attrs'] as const).filter((k) => fresh[k]).map((k) => `• ${L.kinds[k]}: ${fresh[k]}`);
  const text = [L.title, `${L.users}: ${fresh.users}`, ...kinds].join('\n');
  if (!siteUrl) return { text: `${text}\n${L.where}` };
  return { text, button: { text: L.open, url: `${siteUrl}/trackings` } };
}
