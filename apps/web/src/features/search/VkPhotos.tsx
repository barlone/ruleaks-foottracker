import { useMemo, useState } from 'react';
import { ExternalLink, MapPin, User } from 'lucide-react';
import { vkOwnerUrl, vkPhotoUrl, type VkGeoPhoto, type VkGeoPhotos } from '@ft/shared';
import { Button, Card, Dialog, Empty, Segmented, Spinner } from '../../components/ui.tsx';
import { fmtDate } from '../../lib/format.ts';
import { t, tn } from '../../lib/i18n.ts';

// «Фото ВК» в поиске по геоданным: фотографии ВКонтакте, снятые в выбранном круге (photos.search). Картинки идут
// через сервер (/geo/vk-photo): VK закрыт в ряде стран, и чужих источников картинок CSP сайта не пускает.

/** Сколько плиток показывается сразу: тысяча картинок разом — тысяча запросов к серверу. */
const PAGE = 120;

const meters = (m: number | null) => m === null ? '—' : (m >= 1000 ? `${(m / 1000).toFixed(m >= 10_000 ? 0 : 1)} ${t('км')}` : `${m} ${t('м')}`);

export function VkPhotosView({
  data, loading, error, onPoint, openKey, onOpen, onHover,
}: {
  data: VkGeoPhotos | undefined;
  loading: boolean;
  error: string | null;
  /** Открытое фото (ключ) — состояние у страницы: фото открывает и щелчок по его метке на карте. */
  openKey: string | null;
  onOpen: (key: string | null) => void;
  /** Плитка под указателем — её метка выделяется на карте. */
  onHover: (key: string | null) => void;
  /** Поставить точку поиска на место съёмки. */
  onPoint: (p: { lat: number; lon: number }) => void;
}) {
  const [sort, setSort] = useState<'date' | 'near'>('date');
  const [shown, setShown] = useState(PAGE);
  const open: VkGeoPhoto | null = (openKey && data?.items.find((p) => p.key === openKey)) || null;
  const setOpen = (p: VkGeoPhoto | null) => onOpen(p?.key ?? null);
  // VK отдаёт новые первыми; «ближе» — от точки поиска.
  const items = useMemo(() => {
    const list = data?.items ?? [];
    return sort === 'near' ? [...list].sort((a, b) => (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity)) : list;
  }, [data, sort]);

  return (
    <Card className="animate-fade-up space-y-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="text-lg font-bold">{t('Фото ВК')}</h2>
        {loading && <Spinner />}
        {data && !loading && (
          <span className="font-mono text-xs text-mute">
            {t('в области: {n}', { n: data.items.length })}
            {data.items.length > data.noCoords && ` · ${t('отмечены на карте')}`}
            {` · ${t('VK вернул: {n}', { n: data.received })}`}
            {data.total > data.received && ` ${t('из {total} (самые новые за период)', { total: data.total })}`}
            {data.outside > 0 && ` · ${t('вне круга отсеяно: {n}', { n: data.outside })}`}
            {data.noCoords > 0 && ` · ${t('без координат: {n}', { n: data.noCoords })}`}
            {data.broken > 0 && ` · ${t('без картинки: {n}', { n: data.broken })}`}
          </span>
        )}
        {!!items.length && (
          <div className="ml-auto">
            <Segmented value={sort} onChange={setSort} options={[{ value: 'date', label: t('Сначала новые') }, { value: 'near', label: t('Сначала ближние') }]} />
          </div>
        )}
      </div>

      {error && <Empty>{error}</Empty>}
      {data && !loading && !items.length && (
        <Empty>
          {data.received
            ? t('VK вернул фото, но все они вне выбранного круга. Увеличьте радиус.')
            : t('VK не вернул ни одного фото для этой области и периода. Попробуйте задать период или другой радиус.')}
        </Empty>
      )}

      {!!items.length && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2">
          {items.slice(0, shown).map((p) => (
            <button
              key={p.key}
              type="button"
              onClick={() => setOpen(p)}
              onMouseEnter={() => onHover(p.key)}
              onMouseLeave={() => onHover(null)}
              className="group relative aspect-square cursor-pointer overflow-hidden rounded-lg border border-line bg-bg/60 transition hover:border-mint/60"
              title={p.text || undefined}
            >
              <img src={p.thumb} alt="" loading="lazy" decoding="async" className="size-full object-cover" />
              <span className="absolute inset-x-0 bottom-0 flex justify-between gap-2 bg-bg/75 px-1.5 py-1 font-mono text-[10px] text-dim">
                <span>{p.date ? fmtDate(p.date) : '—'}</span>
                <span>{meters(p.distanceM)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {items.length > shown && (
        <div className="flex justify-center">
          <Button size="sm" onClick={() => setShown((n) => n + PAGE)}>
            {t('Показать ещё')} · {items.length - shown} {tn(items.length - shown, 'фото|фото|фото')}
          </Button>
        </div>
      )}

      {open && (
        <Dialog open onOpenChange={(v) => !v && setOpen(null)} title={t('Фото ВК')} wide>
          <div className="space-y-4">
            <a href={open.full} target="_blank" rel="noreferrer" title={t('Открыть в полном размере')}>
              <img src={open.full} alt="" className="mx-auto max-h-[62vh] rounded-lg border border-line object-contain" />
            </a>
            {open.text && <p className="max-h-32 overflow-auto whitespace-pre-wrap text-sm">{open.text}</p>}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 font-mono text-xs text-dim">
              <span>{open.date ? fmtDate(open.date, true) : '—'}</span>
              {open.lat !== null && open.lon !== null
                ? <span>{open.lat.toFixed(6)}, {open.lon.toFixed(6)} · {meters(open.distanceM)}</span>
                : <span>{t('координат нет')}</span>}
            </div>
            <div className="flex flex-wrap gap-2">
              <LinkBtn href={vkPhotoUrl(open)}><ExternalLink size={14} /> {t('Фото в ВК')}</LinkBtn>
              <LinkBtn href={vkOwnerUrl(open.ownerId)}><User size={14} /> {open.ownerId < 0 ? t('Сообщество') : t('Владелец')}</LinkBtn>
              {open.userId !== null && <LinkBtn href={vkOwnerUrl(open.userId)}><User size={14} /> {t('Загрузил')}</LinkBtn>}
              {open.lat !== null && open.lon !== null && (
                <Button
                  size="sm"
                  onClick={() => {
                    onPoint({ lat: open.lat!, lon: open.lon! });
                    setOpen(null);
                  }}
                  title={t('Поставить точку поиска на место съёмки')}
                >
                  <MapPin size={14} /> {t('Точка на карте')}
                </Button>
              )}
            </div>
          </div>
        </Dialog>
      )}
    </Card>
  );
}

function LinkBtn({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line px-3 text-sm text-text transition hover:border-mint/60 hover:text-mint"
    >
      {children}
    </a>
  );
}
