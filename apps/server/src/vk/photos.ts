import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Картинки VK (аватары «Поиска по VK») браузер берёт не с серверов VK, а через наш маршрут /geo/vk-photo
// (vk-photo-files.ts): VK и его CDN закрыты в ряде стран, CSP сайта не пускает чужие источники картинок, и VK не
// видит адреса пользователя. Чтобы маршрут не стал открытым прокси, адрес подписан: отдаются только адреса,
// пришедшие в ответе VK. Имя пути осталось от поиска фото по геолокации (photos.search), который убран: VK этот
// метод больше не поддерживает.

export const VK_PHOTO_PATH = '/geo/vk-photo';

/** Ключ подписи адресов — на время жизни процесса: результаты поиска нигде не хранятся дольше. */
const key = randomBytes(32);
const sign = (url: string) => createHmac('sha256', key).update(url).digest('base64url');

export function proxied(url: string): string {
  return `${VK_PHOTO_PATH}/${sign(url)}/${Buffer.from(url).toString('base64url')}`;
}

/** Адрес картинки из пути /geo/vk-photo/<подпись>/<адрес>; null — подпись не наша. */
export function photoUrlOf(sig: string, data: string): string | null {
  let url: string;
  try {
    url = Buffer.from(data, 'base64url').toString();
  } catch {
    return null;
  }
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(url));
  return a.length === b.length && timingSafeEqual(a, b) ? url : null;
}
