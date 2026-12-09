// Фото ВК по геолокации («Поиск по геоданным» → «Фото ВК»): метод photos.search API VK по точке и радиусу.
// Перенос старого приложения vk-photo (D:\PyProjs\vk_photoX\vk-photo).

/**
 * Радиусы, которые понимает photos.search (метры). Другое значение VK округляет сам и «очень приблизительно»,
 * поэтому сервер спрашивает ближайший больший из этих и отсеивает лишнее по настоящему расстоянию.
 */
export const VK_PHOTO_RADII = [10, 100, 800, 6000, 50_000] as const;

/** Радиус для запроса к VK: наименьший из допустимых, покрывающий круг пользователя. */
export function vkPhotoRadius(radiusM: number): number {
  return VK_PHOTO_RADII.find((r) => r >= radiusM) ?? VK_PHOTO_RADII[VK_PHOTO_RADII.length - 1]!;
}

/** Сколько фото VK отдаёт одним ответом (предел count). */
export const VK_PHOTO_PAGE = 1000;

export interface VkGeoPhoto {
  /** «<owner>_<id>» — как в адресе vk.com/photo…. */
  key: string;
  /** Владелец: отрицательный — сообщество. */
  ownerId: number;
  /** Кто загрузил, если фото в сообществе (иначе null). */
  userId: number | null;
  /** Когда загружено, ISO. */
  date: string | null;
  text: string;
  lat: number;
  lon: number;
  /** Расстояние от точки поиска, метры. */
  distanceM: number;
  /** Адреса картинок на нашем сервере (прокси): миниатюра и полный размер. */
  thumb: string;
  full: string;
  width: number | null;
  height: number | null;
}

export interface VkGeoPhotos {
  /** Сколько фото VK насчитал в своей области (он отдаёт не больше VK_PHOTO_PAGE самых новых). */
  total: number;
  /** Сколько фото пришло от VK и сколько из них вне круга пользователя (отсеяны). */
  received: number;
  outside: number;
  /** Радиус, с которым запрос ушёл в VK. */
  vkRadiusM: number;
  items: VkGeoPhoto[];
}

/** Метры между двумя точками (гаверсинус). */
export function geoDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export const vkPhotoUrl = (p: Pick<VkGeoPhoto, 'key'>) => `https://vk.com/photo${p.key}`;
export const vkOwnerUrl = (id: number) => (id < 0 ? `https://vk.com/club${-id}` : `https://vk.com/id${id}`);
