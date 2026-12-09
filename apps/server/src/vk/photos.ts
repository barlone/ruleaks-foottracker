import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { geoDistanceM, VK_PHOTO_PAGE, vkPhotoRadius, type VkGeoPhoto, type VkGeoPhotos } from '@ft/shared';
import type { VkPool } from './pool.ts';

// Фото ВК по геолокации: photos.search по точке и радиусу — то, что делало старое приложение vk-photo
// (lat, long, radius, sort=0, count=1000), но токеном из пула, а не вшитым в код.
//
// Радиус. VK понимает только несколько значений и ищет «очень приблизительно», поэтому спрашивается ближайший
// больший (vkPhotoRadius), а фото вне круга пользователя отсеиваются по их собственным координатам.
//
// Картинки браузер берёт не с серверов VK, а через наш маршрут /geo/vk-photo (vk-photo-files.ts): VK и его CDN
// закрыты в ряде стран, CSP сайта не пускает чужие источники картинок, и VK не видит адреса пользователя.
// Чтобы маршрут не стал открытым прокси, адрес подписан: отдаются только адреса, пришедшие в ответе VK.

export const VK_PHOTO_PATH = '/geo/vk-photo';

/** Ключ подписи адресов — на время жизни процесса: результаты поиска нигде не хранятся дольше. */
const key = randomBytes(32);
const sign = (url: string) => createHmac('sha256', key).update(url).digest('base64url');

function proxied(url: string): string {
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

interface Size { url: string; width: number; height: number }

function sizesOf(raw: unknown): Size[] {
  if (!Array.isArray(raw)) return [];
  const out: Size[] = [];
  for (const s of raw as { url?: unknown; width?: unknown; height?: unknown }[]) {
    if (!s || typeof s.url !== 'string' || !/^https:\/\//.test(s.url) || s.url.length > 2000) continue;
    out.push({ url: s.url, width: Number(s.width) || 0, height: Number(s.height) || 0 });
  }
  return out.sort((a, b) => a.width - b.width);
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export async function searchVkPhotos(
  pool: VkPool,
  q: { lat: number; lon: number; radiusM: number },
  signal?: AbortSignal,
): Promise<VkGeoPhotos> {
  const vkRadiusM = vkPhotoRadius(q.radiusM);
  const { response } = await pool.call(
    'photos.search',
    { lat: String(q.lat), long: String(q.lon), radius: String(vkRadiusM), sort: '0', count: String(VK_PHOTO_PAGE) },
    { signal },
  );
  const r = (response ?? {}) as { count?: unknown; items?: unknown };
  const raw = Array.isArray(r.items) ? (r.items as Record<string, unknown>[]) : [];

  const items: VkGeoPhoto[] = [];
  let outside = 0;
  for (const p of raw) {
    const id = num(p?.id);
    const ownerId = num(p?.owner_id);
    const lat = num(p?.lat);
    const lon = num(p?.long);
    const sizes = sizesOf(p?.sizes);
    if (id === null || ownerId === null || lat === null || lon === null || !sizes.length) continue;
    const distanceM = Math.round(geoDistanceM(q.lat, q.lon, lat, lon));
    if (distanceM > q.radiusM) {
      outside++;
      continue;
    }
    // Миниатюра — наименьший размер не уже 300 px (плитка), полный — наибольший.
    const thumb = sizes.find((s) => s.width >= 300) ?? sizes[sizes.length - 1]!;
    const full = sizes[sizes.length - 1]!;
    const date = num(p.date);
    const userId = num(p.user_id);
    items.push({
      key: `${ownerId}_${id}`,
      ownerId,
      // 100 — служебное значение VK «загружено от имени сообщества».
      userId: userId !== null && userId > 0 && userId !== 100 && userId !== ownerId ? userId : null,
      date: date ? new Date(date * 1000).toISOString() : null,
      text: typeof p.text === 'string' ? p.text.slice(0, 2000) : '',
      lat,
      lon,
      distanceM,
      thumb: proxied(thumb.url),
      full: proxied(full.url),
      width: full.width || null,
      height: full.height || null,
    });
  }
  return { total: num(r.count) ?? raw.length, received: raw.length, outside, vkRadiusM, items };
}
