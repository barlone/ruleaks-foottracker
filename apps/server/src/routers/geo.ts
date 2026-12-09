import { isUrl } from '@ft/config';
import { appConfig } from '../config.ts';
import { GEO_ASSETS_PATH, GEO_TILES_PATH } from '../geo-files.ts';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { GEO_RADIUS_MAX_M, VK_PHOTO_DATE_RE } from '@ft/shared';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';
import { diagLog } from '../diag.ts';
import { VkError } from '../vk/pool.ts';
import { searchVkPhotos } from '../vk/photos.ts';

// Поиск по геоданным ([config] geo-search): настройки карты для браузера.

const geo = appConfig.geo;

/** Что нужно браузеру, чтобы собрать стиль карты. Относительные адреса — от адреса сайта. */
export type GeoClientConfig = {
  maxZoom: number;
  tiles:
    | { kind: 'raster'; url: string; attribution: string }
    | { kind: 'pmtiles'; url: string; glyphs: string; sprite: string; lang: string };
};

function clientConfig(): GeoClientConfig | null {
  if (!geo.enabled) return null;
  if (geo.tiles === 'raster') return { maxZoom: geo.maxZoom, tiles: { kind: 'raster', url: geo.rasterUrl, attribution: geo.rasterAttribution } };
  const assets = isUrl(geo.assets) ? geo.assets : GEO_ASSETS_PATH;
  return {
    maxZoom: geo.maxZoom,
    tiles: {
      kind: 'pmtiles',
      url: isUrl(geo.pmtiles) ? geo.pmtiles : GEO_TILES_PATH,
      glyphs: `${assets}/fonts/{fontstack}/{range}.pbf`,
      sprite: `${assets}/sprites/v4/dark`,
      lang: geo.lang,
    },
  };
}

export const geoRouter = router({
  /** null — раздел выключен. */
  config: authedProcedure.query(() => clientConfig()),

  /** Есть ли «Фото ВК»: раздел включён и в пуле есть живые токены API VK (их ведёт администратор). */
  vk: authedProcedure.query(async ({ ctx }) => ({ photos: geo.enabled && (await ctx.deps.vk.available()) })),

  /**
   * Фото ВК, снятые в круге (photos.search): до 1000 самых новых. В историю не пишется и на сервере не хранится —
   * это чужие фотографии, а не записи утечек.
   */
  vkPhotos: activeProcedure
    .input(z.object({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
      radius: z.number().int().min(1).max(GEO_RADIUS_MAX_M),
      /** Период загрузки фото, «ГГГГ-ММ-ДД»; обе границы включительно и необязательны. */
      from: z.string().regex(VK_PHOTO_DATE_RE).nullish(),
      to: z.string().regex(VK_PHOTO_DATE_RE).nullish(),
    }))
    .mutation(async ({ ctx, input, signal }) => {
      if (!geo.enabled) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
      try {
        return await searchVkPhotos(ctx.deps.vk, { lat: input.lat, lon: input.lon, radiusM: input.radius, from: input.from, to: input.to }, signal, ctx.user.settings.diag ? (m) => diagLog(ctx.user.id, m) : undefined);
      } catch (e) {
        if (!(e instanceof VkError)) throw e;
        // Отказ VK по самому запросу — в журнал целиком, пользователю — общий текст.
        if (e.code === 'API') console.warn(`vk: photos.search — отказ VK: код ${e.apiCode} ${e.detail}`);
        throw new TRPCError({ code: 'BAD_GATEWAY', message: `VK_${e.code}` });
      }
    }),
});
