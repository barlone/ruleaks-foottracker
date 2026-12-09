import { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource } from 'maplibre-gl';
import { useStore } from '../../lib/store.ts';
import { cssColor, theme as themeStore } from '../../lib/theme.ts';
import { EMPTY, boundsOf, circle, createMap, type GeoConfig, type GeoPoint } from './geoMap.ts';

export type { GeoConfig, GeoPoint } from './geoMap.ts';

const DEFAULT_CENTER: [number, number] = [37.6173, 55.7558];

/** Долгота после щелчка по копии мира справа/слева выходит за ±180 — wrap() возвращает её в диапазон. */
const toPoint = (ll: maplibregl.LngLat): GeoPoint => {
  const w = ll.wrap();
  return { lat: w.lat, lon: w.lng };
};

function markerElement() {
  const el = document.createElement('div');
  el.className = 'ft-geo-marker';
  el.appendChild(document.createElement('span'));
  return el;
}

/** Метка на карте (фото ВК): щелчок по ней — onMark, а не выбор точки. */
export type GeoMark = { key: string; lat: number; lon: number };

const NO_MARKS: GeoMark[] = [];

/**
 * Карта MapLibre с выбором точки: щелчок ставит маркер, маркер можно перетаскивать; вокруг точки — круг радиуса radiusM.
 * focus — счётчик: при его изменении карта показывает круг (или точку) целиком.
 * marks — метки найденного (точки другого цвета), activeMark — выделенная из них.
 */
export function GeoPicker({
  config, point, radiusM, onPick, focus, className, marks = NO_MARKS, activeMark = null, onMark,
}: {
  config: GeoConfig;
  point: GeoPoint | null;
  radiusM: number | null;
  onPick: (p: GeoPoint) => void;
  focus: number;
  className?: string;
  marks?: GeoMark[];
  activeMark?: string | null;
  onMark?: (key: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const pickRef = useRef(onPick);
  const markRef = useRef(onMark);
  /** Вид карты: при смене темы она создаётся заново, а показывать должна то же место. */
  const viewRef = useRef<{ center: [number, number]; zoom: number } | null>(null);
  // Слой круга можно добавить только после загрузки стиля.
  const [ready, setReady] = useState(false);
  const theme = useStore(themeStore);

  useEffect(() => {
    pickRef.current = onPick;
    markRef.current = onMark;
  }, [onPick, onMark]);

  useEffect(() => {
    const view = viewRef.current;
    const map = createMap(box.current!, config, theme, view?.center ?? (point ? [point.lon, point.lat] : DEFAULT_CENTER), view?.zoom ?? 10);
    const accent = cssColor('--color-mint');
    const markColor = cssColor('--color-warn');
    const markEdge = cssColor('--color-bg');
    map.on('click', (e) => {
      // Щелчок по метке открывает её (верхнюю из лежащих в этом месте), а не переносит точку поиска.
      const hit = map.getLayer('marks') ? map.queryRenderedFeatures(e.point, { layers: ['marks', 'marks-active'] })[0] : undefined;
      const key = hit?.properties?.key;
      if (typeof key === 'string' && markRef.current) markRef.current(key);
      else pickRef.current(toPoint(e.lngLat));
    });
    map.on('load', () => {
      map.addSource('pick', { type: 'geojson', data: EMPTY });
      map.addLayer({ id: 'pick-fill', type: 'fill', source: 'pick', paint: { 'fill-color': accent, 'fill-opacity': 0.12 } });
      map.addLayer({ id: 'pick-line', type: 'line', source: 'pick', paint: { 'line-color': accent, 'line-width': 1.5 } });
      map.addSource('marks', { type: 'geojson', data: EMPTY });
      map.addLayer({
        id: 'marks', type: 'circle', source: 'marks',
        paint: { 'circle-radius': 5, 'circle-color': markColor, 'circle-opacity': 0.85, 'circle-stroke-color': markEdge, 'circle-stroke-width': 1 },
      });
      // Выделенная метка — поверх остальных, крупнее и с обводкой цвета меток.
      map.addLayer({
        id: 'marks-active', type: 'circle', source: 'marks', filter: ['==', ['get', 'key'], ''],
        paint: { 'circle-radius': 9, 'circle-color': markEdge, 'circle-stroke-color': markColor, 'circle-stroke-width': 3 },
      });
      for (const layer of ['marks', 'marks-active']) {
        map.on('mouseenter', layer, () => (map.getCanvas().style.cursor = 'pointer'));
        map.on('mouseleave', layer, () => (map.getCanvas().style.cursor = ''));
      }
      setReady(true);
    });

    const marker = new maplibregl.Marker({ element: markerElement(), draggable: true });
    marker.on('dragend', () => pickRef.current(toPoint(marker.getLngLat())));

    mapRef.current = map;
    markerRef.current = marker;
    return () => {
      viewRef.current = { center: map.getCenter().toArray(), zoom: map.getZoom() };
      map.remove();
      mapRef.current = null;
      markerRef.current = null;
      setReady(false);
    };
    // Стиль и карта создаются заново только при смене настроек или темы; точка дальше двигается эффектами ниже.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, theme]);

  const lat = point?.lat;
  const lon = point?.lon;

  useEffect(() => {
    const map = mapRef.current;
    const marker = markerRef.current;
    if (!map || !marker) return;
    if (lat === undefined || lon === undefined) marker.remove();
    else marker.setLngLat([lon, lat]).addTo(map);
  }, [config, theme, lat, lon]);

  useEffect(() => {
    if (!ready) return;
    const src = mapRef.current?.getSource<GeoJSONSource>('pick');
    src?.setData(lat !== undefined && lon !== undefined && radiusM ? circle({ lat, lon }, radiusM) : EMPTY);
  }, [ready, lat, lon, radiusM]);

  useEffect(() => {
    if (!ready) return;
    mapRef.current?.getSource<GeoJSONSource>('marks')?.setData({
      type: 'FeatureCollection',
      features: marks.map((m) => ({ type: 'Feature', properties: { key: m.key }, geometry: { type: 'Point', coordinates: [m.lon, m.lat] } })),
    });
  }, [ready, marks]);

  useEffect(() => {
    if (ready) mapRef.current?.setFilter('marks-active', ['==', ['get', 'key'], activeMark ?? '']);
  }, [ready, activeMark]);

  useEffect(() => {
    const map = mapRef.current;
    if (!focus || !map || lat === undefined || lon === undefined) return;
    // Задержка — чтобы карта не прыгала на каждую набранную цифру («5» → «59» → «59.9»).
    const t = setTimeout(() => {
      if (!radiusM) {
        map.easeTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 13), duration: 400 });
        return;
      }
      map.fitBounds(boundsOf([{ lat, lon, radiusM }])!, { padding: 24, maxZoom: config.maxZoom, duration: 400 });
    }, 350);
    return () => clearTimeout(t);
    // Только по focus: точка, выбранная на самой карте, не должна двигать вид.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  return <div ref={box} className={className} />;
}
