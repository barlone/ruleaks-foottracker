import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { geoDistanceM, VK_PHOTO_PAGE, vkPhotoPeriod, vkPhotoRadius, type VkGeoPhoto, type VkGeoPhotos } from '@ft/shared';
import type { VkPool } from './pool.ts';
import { VK_API_VERSION } from './request.ts';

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

/** Версия API VK для photos.search. Объект фото в ней тот же: id, owner_id, sizes (url, width, height), lat, long, date. */
const PHOTO_API_VERSION = '5.199';

/**
 * VK ответил пустым списком — в чём дело? Тот же запрос с одним изменением за раз (только при включённой
 * диагностике, несколько лишних запросов): по строке журнала видно, что именно обнуляет выдачу — период, радиус,
 * версия API, сортировка — или геопоиск фото не отвечает вовсе.
 */
async function probeEmpty(pool: VkPool, params: Record<string, string>, log: (msg: string) => void, signal?: AbortSignal) {
  const { start_time: _s, end_time: _e, ...noPeriod } = params;
  const { radius: _r, ...noRadius } = noPeriod;
  const year = (y: number) => String(Date.UTC(y, 0, 1) / 1000);
  const tries: [string, Record<string, string>][] = [
    ['без периода', noPeriod],
    ['без периода, радиус 6000', { ...noPeriod, radius: '6000' }],
    ['без периода и радиуса', noRadius],
    ['период 2014–2016', { ...noPeriod, start_time: year(2014), end_time: year(2017) }],
    ['период 2019–2021', { ...noPeriod, start_time: year(2019), end_time: year(2022) }],
    ['без периода, sort=1', { ...noPeriod, sort: '1' }],
    [`без периода, версия API ${VK_API_VERSION}`, { ...noPeriod, v: VK_API_VERSION }],
    ['без периода, count=100', { ...noPeriod, count: '100' }],
    ['текстовый поиск q=Москва без координат', { q: 'Москва', count: '10', v: PHOTO_API_VERSION }],
  ];
  const out: string[] = [];
  for (const [name, p] of tries) {
    try {
      const r = ((await pool.call('photos.search', p, { signal })).response ?? {}) as { count?: unknown; items?: unknown };
      out.push(`${name}: count ${String(r.count)}, получено ${Array.isArray(r.items) ? r.items.length : '—'}`);
    } catch (e) {
      out.push(`${name}: ошибка ${e instanceof Error ? e.message.slice(0, 120) : String(e)}`);
    }
  }
  log(`vk: photos.search — пустой ответ, пробные запросы: ${out.join(' | ')}`);
  // Возможная замена: записи с геометкой (newsfeed.search по координатам). Только форма ответа — имена полей,
  // сколько записей с координатами и с фото; текстов и авторов в журнале нет.
  const lat = params.lat!;
  const long = params.long!;
  const feeds: [string, Record<string, string>][] = [
    ['по координатам', { latitude: lat, longitude: long, count: '50' }],
    ['по координатам, extended', { latitude: lat, longitude: long, count: '50', extended: '1' }],
    ['по координатам, q=фото', { q: 'фото', latitude: lat, longitude: long, count: '50' }],
    ['по координатам, версия API 5.199', { latitude: lat, longitude: long, count: '50', v: '5.199' }],
    ['q=Москва без координат', { q: 'Москва', count: '50' }],
  ];
  const fout: string[] = [];
  for (const [name, p] of feeds) {
    try {
      const r = ((await pool.call('newsfeed.search', p, { signal })).response ?? {}) as { count?: unknown; total_count?: unknown; items?: unknown };
      const list = Array.isArray(r.items) ? (r.items as Record<string, unknown>[]) : [];
      const withGeo = list.filter((i) => i && typeof i === 'object' && i.geo).length;
      const withPhoto = list.filter((i) => Array.isArray(i?.attachments) && (i.attachments as { type?: unknown }[]).some((a) => a?.type === 'photo')).length;
      const first = list[0] && typeof list[0] === 'object' ? Object.keys(list[0]).sort().join(',') : '';
      const geo = list.find((i) => i?.geo)?.geo;
      fout.push(
        `${name}: count ${String(r.count)}, total_count ${String(r.total_count)}, получено ${list.length}, с geo ${withGeo}, с фото ${withPhoto}`
        + (first ? `, поля записи: ${first}` : '') + (geo && typeof geo === 'object' ? `, поля geo: ${Object.keys(geo).sort().join(',')}` : ''),
      );
    } catch (e) {
      fout.push(`${name}: ошибка ${e instanceof Error ? e.message.slice(0, 120) : String(e)}`);
    }
  }
  log(`vk: newsfeed.search — пробные запросы: ${fout.join(' | ')}`);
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
  q: { lat: number; lon: number; radiusM: number; from?: string | null; to?: string | null },
  signal?: AbortSignal,
  /** Журнал диагностики; задан — пустой ответ VK ещё и разбирается пробными запросами (probeEmpty). */
  diag?: (msg: string) => void,
): Promise<VkGeoPhotos> {
  const diagnose = !!diag;
  const log = diag ?? (() => {});
  const vkRadiusM = vkPhotoRadius(q.radiusM);
  // Версия API — своя для поиска фото (PHOTO_API_VERSION), остальные методы идут с общей VK_API_VERSION.
  const params: Record<string, string> = {
    lat: String(q.lat), long: String(q.lon), radius: String(vkRadiusM), sort: '0', count: String(VK_PHOTO_PAGE), v: PHOTO_API_VERSION,
  };
  // Период загрузки фото: без него VK отдаёт самые новые.
  const period = vkPhotoPeriod(q.from, q.to);
  if (period.start !== null) params.start_time = String(period.start);
  if (period.end !== null) params.end_time = String(period.end);
  const { response } = await pool.call('photos.search', params, { signal });
  const r = (response ?? {}) as { count?: unknown; items?: unknown };
  const raw = Array.isArray(r.items) ? (r.items as Record<string, unknown>[]) : [];

  const items: VkGeoPhoto[] = [];
  let outside = 0;
  let noCoords = 0;
  let broken = 0;
  for (const p of raw) {
    const id = num(p?.id);
    const ownerId = num(p?.owner_id);
    const sizes = sizesOf(p?.sizes);
    if (id === null || ownerId === null || !sizes.length) {
      broken++;
      continue;
    }
    // Координаты VK даёт не всегда: такое фото он сам отнёс к области — показываем, но по кругу проверить нечем.
    const lat = num(p.lat);
    const lon = num(p.long);
    const located = lat !== null && lon !== null;
    const distanceM = located ? Math.round(geoDistanceM(q.lat, q.lon, lat, lon)) : null;
    if (distanceM !== null && distanceM > q.radiusM) {
      outside++;
      continue;
    }
    if (!located) noCoords++;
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
      lat: located ? lat : null,
      lon: located ? lon : null,
      distanceM,
      thumb: proxied(thumb.url),
      full: proxied(full.url),
      width: full.width || null,
      height: full.height || null,
    });
  }
  const total = num(r.count) ?? raw.length;
  // Что именно ответил VK — в журнал (без координат запроса): по этой строке видно, пуст ли ответ или фото отсеяны.
  log(`vk: photos.search — радиус ${vkRadiusM} м${period.start !== null || period.end !== null ? ', с периодом' : ''}: count ${total}, получено ${raw.length}, показано ${items.length}, вне круга ${outside}, без координат ${noCoords}, без картинки ${broken}`);
  // Форма ответа — только имена полей, без значений: пустой ответ, непривычная структура или фото без lat / long.
  const shape = (v: unknown) => (v && typeof v === 'object' ? (Array.isArray(v) ? `массив[${v.length}]` : Object.keys(v).sort().join(',')) : typeof v);
  log(`vk: photos.search — параметры: ${Object.keys(params).sort().join(',')}; ответ: {${shape(response)}}${raw.length ? `; поля первого фото: ${shape(raw[0])}` : ''}`);
  if (!raw.length && diagnose) await probeEmpty(pool, params, log, signal);
  return { total, received: raw.length, outside, noCoords, broken, vkRadiusM, items };
}
