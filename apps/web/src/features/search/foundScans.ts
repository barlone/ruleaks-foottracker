import { useMemo } from 'react';
import { PHOTOS_FIELD, SCANS_FIELD, type LeakCard, type LeakImageField } from '@ft/shared';
import { trpc, type RouterOutputs } from '../../lib/trpc.ts';

// Сканы документов и фотографии людей из результатов поиска: группы по записям утечек без повторов (бокс — ScansBox.tsx).

export type Meta = NonNullable<RouterOutputs['scans']['meta'][string]>;

/** Картинка записи: field — из какого хранилища (скан документа или фотография). */
export interface FoundImage {
  field: LeakImageField;
  id: string;
}

/** Ключ картинки: хранилища разные, uuid в них независимы. */
export const imageKey = (x: FoundImage) => `${x.field}:${x.id}`;

/** Картинки одной записи утечки (фотографии и документы одного человека). */
export interface ScanGroup {
  key: string;
  person: string | null;
  leak: string;
  images: FoundImage[];
}

/** uuid картинок из записей утечек: сначала фотографии, потом сканы; уже показанная в другой записи не повторяется. */
function scanGroups(leaks: LeakCard[], fields: LeakImageField[]): ScanGroup[] {
  const seen = new Set<string>();
  const out: ScanGroup[] = [];
  for (const card of leaks) for (const t of card.tuples ?? []) {
    const images = fields
      .flatMap((field) => (t[field] ?? []).map((s) => ({ field, id: s.toLowerCase() })))
      .filter((x) => !seen.has(imageKey(x)) && seen.add(imageKey(x)));
    if (images.length) out.push({ key: `${card.leak}:${t.tuple}`, person: t.names?.[0] ?? null, leak: card.leak, images });
  }
  return out;
}

/**
 * Один и тот же файл бывает загружен в хранилище несколько раз (разные uuid, один sha256) и привязан к разным
 * записям утечки — показывается только первая копия; запись, у которой не осталось картинок, не показывается.
 * Фотографий это не касается: photostore двух одинаковых файлов не хранит.
 */
function dropDuplicates(groups: ScanGroup[], meta: Record<string, Meta | null> | undefined): ScanGroup[] {
  if (!meta) return groups;
  const seen = new Set<string>();
  const out: ScanGroup[] = [];
  for (const g of groups) {
    const images = g.images.filter((x) => {
      const sha = x.field === SCANS_FIELD ? meta[x.id]?.sha256 : null;
      return !sha || (!seen.has(sha) && !!seen.add(sha));
    });
    if (images.length) out.push(images.length === g.images.length ? g : { ...g, images });
  }
  return out;
}

export interface FoundScans {
  /** Путь картинок (/scans/<поиск>); null — оба хранилища выключены. */
  path: string | null;
  groups: ScanGroup[];
  /** Сколько сканов и фотографий (без дублей). */
  counts: Record<LeakImageField, number>;
  /** Описания сканов; у фотографий их нет. */
  meta: Record<string, Meta | null> | undefined;
  metaError: boolean;
}

/**
 * Картинки из результатов простого поиска (leaks = null — их нет). Хук, а не часть бокса: их число без дублей
 * нужно ещё и фильтру атрибутов, поэтому метаданные (там sha256) запрашиваются здесь.
 */
const META_CHUNK = 100;

export function useFoundScans(jobId: string | undefined, leaks: LeakCard[] | null): FoundScans {
  const cfg = trpc.scans.config.useQuery(undefined, { staleTime: Infinity });
  const path = cfg.data?.imagePath && jobId ? `${cfg.data.imagePath}/${jobId}` : null;
  const withScans = !!cfg.data?.scans;
  const withPhotos = !!cfg.data?.photos;
  const raw = useMemo(
    () => (path && leaks ? scanGroups(leaks, [...(withPhotos ? [PHOTOS_FIELD] as const : []), ...(withScans ? [SCANS_FIELD] as const : [])]) : []),
    [path, leaks, withScans, withPhotos],
  );
  const ids = useMemo(() => raw.flatMap((g) => g.images.filter((x) => x.field === SCANS_FIELD).map((x) => x.id)), [raw]);
  // Запрос — GET с id в адресе: частями по META_CHUNK, иначе сотни сканов дали бы слишком длинный адрес (414) или
  // превысили предел процедуры.
  const chunks = useMemo(() => Array.from({ length: Math.ceil(ids.length / META_CHUNK) }, (_, i) => ids.slice(i * META_CHUNK, (i + 1) * META_CHUNK)), [ids]);
  const parts = trpc.useQueries((q) => chunks.map((part) => q.scans.meta({ jobId: jobId!, ids: part }, { staleTime: 0, retry: false })));
  const ready = parts.length > 0 && parts.every((p) => p.data);
  const stamp = parts.map((p) => p.dataUpdatedAt).join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const meta = useMemo(() => (ready ? Object.assign({}, ...parts.map((p) => p.data)) as NonNullable<(typeof parts)[number]['data']> : undefined), [ready, stamp]);
  const groups = useMemo(() => dropDuplicates(raw, meta), [raw, meta]);
  const count = (f: LeakImageField) => groups.reduce((n, g) => n + g.images.filter((x) => x.field === f).length, 0);
  return { path, groups, counts: { scans: count(SCANS_FIELD), photos: count(PHOTOS_FIELD) }, meta, metaError: parts.some((p) => p.isError) };
}
