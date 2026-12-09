import type { DossierItem } from '@ft/shared';

type Platform = Extract<DossierItem, { type: 'link' }>['platform'];

/** Платформа ссылки по адресу — для элемента «Соцсети и ссылки» досье. */
export function guessPlatform(url: string): Platform {
  // По имени хоста, а не по подстроке адреса: «dropbox.com» — не «x.com», «…/t.me/…» в пути — не Telegram.
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase();
  } catch {
    return 'web';
  }
  const on = (...names: string[]) => names.some((n) => host === n || host.endsWith(`.${n}`));
  if (on('vk.com', 'vk.ru', 'vkontakte.ru')) return 'vk';
  if (on('t.me', 'telegram.me', 'telegram.org', 'telegram.dog')) return 'telegram';
  if (on('ok.ru', 'odnoklassniki.ru')) return 'ok';
  if (on('instagram.com', 'instagr.am')) return 'instagram';
  if (on('facebook.com', 'fb.com', 'fb.me')) return 'facebook';
  if (on('x.com', 'twitter.com')) return 'x';
  if (on('youtube.com', 'youtu.be')) return 'youtube';
  return 'web';
}
