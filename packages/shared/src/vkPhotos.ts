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
  /** Координаты съёмки; null — VK нашёл фото в области, но координат в ответе не дал. */
  lat: number | null;
  lon: number | null;
  /** Расстояние от точки поиска, метры; null — координат нет. */
  distanceM: number | null;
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
  /** Сколько из показанных без координат (на карте их нет, по кругу не проверены). */
  noCoords: number;
  /** Сколько фото пропущено: в ответе VK нет картинки или номера. */
  broken: number;
  /** Радиус, с которым запрос ушёл в VK. */
  vkRadiusM: number;
  items: VkGeoPhoto[];
}

/** Дата «ГГГГ-ММ-ДД» (поле выбора даты). */
export const VK_PHOTO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Границы периода загрузки фото в секундах Unix (start_time / end_time photos.search): день «с» — с его начала,
 * день «по» — до конца, по UTC. null — граница не задана или дата не разобрана.
 */
export function vkPhotoPeriod(from?: string | null, to?: string | null): { start: number | null; end: number | null } {
  const day = (s: string | null | undefined) => {
    if (!s || !VK_PHOTO_DATE_RE.test(s)) return null;
    const ms = Date.parse(`${s}T00:00:00Z`);
    // 2026-02-31 Date.parse сдвинул бы на март — такой даты нет.
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s ? Math.floor(ms / 1000) : null;
  };
  let start = day(from);
  let end = day(to);
  // Границы перепутаны — период тот же, от ранней к поздней.
  if (start !== null && end !== null && start > end) [start, end] = [end, start];
  return { start, end: end === null ? null : end + 86_400 - 1 };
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
