import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import * as RDialog from '@radix-ui/react-dialog';
import clsx from 'clsx';
import { Check, ChevronLeft, ChevronRight, Copy, Download, ExternalLink, FileImage, FolderPlus, RotateCcw, RotateCw, X } from 'lucide-react';
import { LEAK_IMAGE_LABELS, MEDIA_FILE_MAX_BYTES, PHOTOS_FIELD, SCANS_FIELD, scanDoctypeLabel, type LeakImageField } from '@ft/shared';
import { Card, Spinner, Tag } from '../../components/ui.tsx';
import { t, tn } from '../../lib/i18n.ts';
import { imageDataUrl } from '../../lib/shotImage.ts';
import { SaveScanDialog } from './SaveScanDialog.tsx';
import { imageKey, type FoundImage, type FoundScans, type Meta } from './foundScans.ts';

// Сканы документов из результатов поиска ([scanstore-api]): в записи утечки ключ scans — uuid сканов,
// картинку сервер отдаёт по /scans/<jobId>/<uuid> (scans.config.imagePath), подписи — из scans.meta.
// Фотографии человека ([photostore-api], ключ photos) — в том же боксе и том же окне, по /scans/<jobId>/photo/<uuid>.

/** Подпись типа документа на текущем языке (вызывать при отрисовке). */
const doctypeLabel = (type: string | undefined) => t(scanDoctypeLabel(type));
const imageLabel = (field: LeakImageField, meta: Meta | undefined) => (field === PHOTOS_FIELD ? t('Фотография') : doctypeLabel(meta?.doctype));

/**
 * Версия адреса картинок (?v=): сервер параметр не читает, он только делает адрес новым для кэшей.
 * 2 — пока /scans не проксировался, браузеры (и Cloudflare с его Browser Cache TTL) закэшировали под старыми
 * адресами index.html и подставляли его в <img>. Увеличить, если в кэшах снова окажется не то.
 */
const SCAN_URL_REV = 2;

/** Бокс с превью сканов документов и фотографий; клик открывает картинку целиком. shown — какие из них оставил фильтр «Атрибуты». */
export function ScansBox({ scans, shown }: { scans: FoundScans; shown: (field: LeakImageField) => boolean }) {
  const { meta: metaData, path } = scans;
  const withPhotos = shown(PHOTOS_FIELD) && scans.counts.photos > 0;
  const withScans = shown(SCANS_FIELD) && scans.counts.scans > 0;
  const groups = useMemo(
    () =>
      scans.groups
        .map((g) => ({ ...g, images: g.images.filter((x) => (x.field === PHOTOS_FIELD ? withPhotos : withScans)) }))
        .filter((g) => g.images.length > 0),
    [scans.groups, withPhotos, withScans],
  );
  const all = useMemo(() => groups.flatMap((g) => g.images.map((image) => ({ ...image, group: g }))), [groups]);
  // Номер открытой картинки в all. Новый результат поиска — новый бокс (key), окно закрывается само.
  const [open, setOpen] = useState<number | null>(null);

  if (!all.length || !path) return null;
  const src = (x: FoundImage) => `${path}/${x.field === PHOTOS_FIELD ? 'photo/' : ''}${x.id}?v=${SCAN_URL_REV}`;
  const metaOf = (x: FoundImage) => (x.field === SCANS_FIELD ? metaData?.[x.id] : undefined);
  const index = new Map(all.map((s, i) => [imageKey(s), i]));
  // Подпись группы нужна, только когда записей несколько.
  const titled = groups.length > 1;

  return (
    <Card title={t(withPhotos && withScans ? 'Фотографии и сканы документов' : LEAK_IMAGE_LABELS[withPhotos ? PHOTOS_FIELD : SCANS_FIELD])} actions={<Tag tone="dim">{all.length}</Tag>}>
      <div className="space-y-4">
        {groups.map((g) => (
          <div key={g.key}>
            {titled && (
              <div className="mb-2 font-mono text-[11px] text-dim">
                {g.person && <span className="text-text">{g.person}</span>}
                {g.person && ' · '}
                {g.leak}
              </div>
            )}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
              {g.images.map((x) => (
                <ScanThumb
                  key={imageKey(x)}
                  field={x.field}
                  src={src(x)}
                  meta={metaOf(x) ?? undefined}
                  missing={metaOf(x) === null}
                  onOpen={() => setOpen(index.get(imageKey(x))!)}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
      {withScans && scans.metaError && <p className="mt-3 font-mono text-[11px] text-warn">{t('Не удалось получить описания сканов — показаны только изображения')}</p>}
      <ScanViewer
        scans={all.map((s) => ({ id: s.id, field: s.field, src: src(s), meta: metaOf(s) ?? undefined, person: s.group.person, leak: s.group.leak }))}
        index={open}
        onIndex={setOpen}
      />
    </Card>
  );
}

/**
 * Почему картинка не загрузилась: тот же адрес запрашивается заново и описывается ответ (статус, тип, размер).
 * Браузер не сообщает причину ошибки <img>, а без неё не отличить 401, 502 хранилища и index.html от прокси.
 */
async function probeImage(src: string): Promise<string> {
  const describe = async (cache: RequestCache) => {
    try {
      const r = await fetch(src, { cache });
      const size = (await r.arrayBuffer()).byteLength;
      return `HTTP ${r.status}, ${r.headers.get('content-type') ?? t('без типа')}, ${tn(size, '{n} байт|{n} байта|{n} байт')}`;
    } catch (e) {
      return t('сеть: {error}', { error: e instanceof Error ? e.message : String(e) });
    }
  };
  // <img> берёт ответ и из кэша браузера: если там не то же, что отдаёт сервер, — виноват кэш.
  const server = await describe('no-store');
  const cached = await describe('force-cache');
  return cached === server ? server : t('сервер: {server}; кэш браузера: {cached}', { server, cached });
}

function ScanThumb({ field, src, meta, missing, onOpen }: { field: LeakImageField; src: string; meta: Meta | undefined; missing: boolean; onOpen: () => void }) {
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  const [reason, setReason] = useState<string | null>(null);
  const photo = field === PHOTOS_FIELD;
  const failed = missing || state === 'error';
  const onError = () => {
    setState('error');
    void probeImage(src).then((r) => {
      setReason(r);
      // i18n-ignore: сообщение в консоль разработчика
      console.warn(`картинка ${src} не загрузилась: ${r}`);
    });
  };
  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={failed}
      // Описание есть, а картинка не загрузилась — это не «нет скана», а сбой выдачи картинки (/scans не проксируется, хранилище недоступно).
      title={
        missing
          ? t('Скан не найден в хранилище')
          : failed
            ? photo
              ? reason ? t('Не удалось загрузить фотографию: {reason}', { reason }) : t('Не удалось загрузить фотографию')
              : reason ? t('Не удалось загрузить изображение скана: {reason}', { reason }) : t('Не удалось загрузить изображение скана')
            : photo ? t('Открыть фотографию') : t('Открыть скан')
      }
      className={clsx(
        'group flex flex-col overflow-hidden rounded-lg border border-line bg-bg-soft text-left transition',
        failed ? 'cursor-default opacity-60' : 'cursor-zoom-in hover:border-mint/60 hover:shadow-glow-sm',
      )}
    >
      {/* Явная строка сетки: иначе max-h-full не действует и вертикальная картинка закрывает подпись. */}
      <div className="relative grid h-36 grid-rows-[minmax(0,1fr)] place-items-center bg-bg">
        {failed ? (
          <FileImage size={28} className="text-mute" />
        ) : (
          <>
            {state === 'loading' && <Spinner className="absolute size-5" />}
            <img
              src={src}
              alt={imageLabel(field, meta)}
              loading="lazy"
              decoding="async"
              onLoad={() => setState('ok')}
              onError={onError}
              className={clsx('max-h-full max-w-full object-contain transition', state === 'ok' ? 'opacity-100' : 'opacity-0')}
            />
          </>
        )}
      </div>
      <div className="space-y-0.5 border-t border-line-soft px-2 py-1.5">
        <div className="truncate font-mono text-[10px] uppercase tracking-wide text-mint">{meta ? doctypeLabel(meta.doctype) : failed ? t('Нет файла') : photo ? t('Фотография') : t('Скан')}</div>
        {meta?.docnum && <div className="truncate font-mono text-[11px] text-dim">{meta.docnum}</div>}
        {reason && <div className="font-mono text-[10px] leading-tight break-words text-danger">{reason}</div>}
      </div>
    </button>
  );
}

interface ViewerScan {
  id: string;
  field: LeakImageField;
  src: string;
  meta: Meta | undefined;
  person: string | null;
  leak: string;
}

/**
 * Скан, повёрнутый на deg (кратно 90°), в PNG или JPEG; maxSide — уменьшить до этого размера по большей стороне.
 * Картинка с того же origin — canvas не «загрязняется».
 */
async function renderScan(src: string, deg: number, type: 'image/png' | 'image/jpeg', maxSide = Infinity): Promise<Blob> {
  const img = new Image();
  img.src = src;
  await img.decode();
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * k);
  const h = Math.round(img.naturalHeight * k);
  const quarter = deg % 180 !== 0;
  const canvas = document.createElement('canvas');
  canvas.width = quarter ? h : w;
  canvas.height = quarter ? w : h;
  const ctx = canvas.getContext('2d')!;
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(t('не удалось подготовить изображение')))), type, 0.92));
}

/** Исходный файл скана (из кэша браузера). */
const fetchScan = (src: string) => fetch(src).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(t('изображение не загрузилось ({status})', { status: r.status })))));

const blobToDataUrl = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });

/** Больше этого по большей стороне скан в досье уменьшается: пока нет S3, медиа досье хранятся в БД как data URL. */
const MEDIA_MAX_SIDE = 2400;

/** Имя файла: тип_номер.jpg (или uuid, если номера нет), у фотографии — photo_uuid.jpg. */
const scanFileName = (scan: ViewerScan) => `${scan.meta?.doctype ?? (scan.field === PHOTOS_FIELD ? 'photo' : 'scan')}_${scan.meta?.docnum ?? scan.id}`.replace(/[^\p{L}\p{N}._-]+/gu, '_') + '.jpg';

/**
 * Окно со сканом или фотографией целиком: ←/→ — соседние картинки (сканы и фотографии подряд, как в боксе), Esc — закрыть. Поворот — на экране и в сохраняемом/копируемом
 * изображении; без поворота сохраняется исходный файл как есть.
 */
function ScanViewer({ scans, index, onIndex }: { scans: ViewerScan[]; index: number | null; onIndex: (i: number | null) => void }) {
  const scan = index === null ? null : scans[index];
  // Естественный размер картинки (после загрузки) и угол поворота: накапливается (−90, 360…), чтобы анимация шла в нужную сторону.
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [rotation, setRotation] = useState(0);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<{ ok: boolean; text: string; dossierId?: string } | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [lastDossierId, setLastDossierId] = useState('');
  useEffect(() => {
    setNatural(null);
    setRotation(0);
    setFlash(null);
  }, [scan?.src]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), flash.dossierId ? 8000 : flash.ok ? 1500 : 4000);
    return () => clearTimeout(t);
  }, [flash]);

  // Поле под картинкой: повёрнутая картинка вписывается в него своим повёрнутым габаритом.
  const [field, setField] = useState<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    if (!field) return;
    const ro = new ResizeObserver(() => setBox({ w: field.clientWidth - 32, h: field.clientHeight - 32 }));
    ro.observe(field);
    return () => ro.disconnect();
  }, [field]);

  const step = (d: number) => index !== null && scans.length > 1 && onIndex((index + d + scans.length) % scans.length);
  const deg = ((rotation % 360) + 360) % 360;

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    try {
      setFlash({ ok: true, text: await fn() });
    } catch (e) {
      setFlash({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  const save = (s: ViewerScan) =>
    run(async () => {
      const blob = deg === 0 ? await fetchScan(s.src) : await renderScan(s.src, deg, 'image/jpeg');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = scanFileName(s);
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      return t('Сохранено');
    });
  const copy = (s: ViewerScan) =>
    run(async () => {
      // Буфер обмена принимает картинки только в PNG и только в безопасном контексте (HTTPS, localhost).
      if (!window.isSecureContext || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        throw new Error(t('Копирование картинок недоступно: сайт открыт не по HTTPS'));
      }
      // Промис, а не готовый Blob: Safari требует вызвать write сразу в обработчике клика.
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': renderScan(s.src, deg, 'image/png') })]);
      } catch (e) {
        if (e instanceof DOMException && e.name === 'NotAllowedError') throw new Error(t('Браузер не разрешил запись в буфер обмена'));
        throw e;
      }
      return t('Скопировано');
    });

  /**
   * Картинка для досье: исходный файл, а повёрнутая или слишком большая — перекодированная в JPEG. Файл тяжелее
   * предела встроенных медиа ужимается (как в окне добавления медиа) — иначе сервер отказал бы MEDIA_TOO_LARGE.
   */
  const mediaDataUrl = async (s: ViewerScan) => {
    const big = !natural || Math.max(natural.w, natural.h) > MEDIA_MAX_SIDE;
    return imageDataUrl(deg === 0 && !big ? await fetchScan(s.src) : await renderScan(s.src, deg, 'image/jpeg', MEDIA_MAX_SIDE), MEDIA_FILE_MAX_BYTES);
  };

  // Пока размеры неизвестны — обычное вписывание; дальше — явные размеры с учётом поворота.
  let imgStyle: CSSProperties | undefined;
  if (natural && box.w > 0 && box.h > 0) {
    const quarter = deg % 180 !== 0;
    const k = Math.min(box.w / (quarter ? natural.h : natural.w), box.h / (quarter ? natural.w : natural.h), 1);
    imgStyle = { width: natural.w * k, height: natural.h * k, maxWidth: 'none', maxHeight: 'none', transform: `rotate(${rotation}deg)` };
  }

  const m = scan?.meta;
  const person = m?.personName ?? scan?.person;
  return (
    <RDialog.Root open={scan != null} onOpenChange={(v) => !v && onIndex(null)}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-40 bg-bg/85 backdrop-blur-sm" />
        <RDialog.Content
          // Фокус — на само окно, а не на первую кнопку: оставшись на превью, он не пускал бы сюда ←/→.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).focus();
          }}
          onKeyDown={(e) => {
            if (!e.currentTarget.contains(e.target as Node)) return;
            if (e.key === 'ArrowLeft') step(-1);
            else if (e.key === 'ArrowRight') step(1);
            else return;
            e.preventDefault();
          }}
          className="fixed inset-0 z-50 flex flex-col outline-none"
        >
          {scan && (
            <>
              <header className="flex items-center gap-3 border-b border-line bg-panel/90 px-4 py-2">
                <RDialog.Title className="label-mono truncate">{imageLabel(scan.field, m)}</RDialog.Title>
                <RDialog.Description className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-dim">
                  {m?.docnum && <span className="text-text">{m.docnum}</span>}
                  {person && <span>{person}</span>}
                  {m?.personBday && <span>{m.personBday}</span>}
                  {m && m.width > 0 && <span className="text-mute">{m.width}×{m.height}</span>}
                  {scan.field === PHOTOS_FIELD && natural && <span className="text-mute">{natural.w}×{natural.h}</span>}
                  <span className="text-mute">{scan.leak}</span>
                </RDialog.Description>
                {flash && (
                  <span className={clsx('font-mono text-[11px]', flash.ok ? 'text-mint' : 'text-danger')}>
                    {flash.text}
                    {flash.dossierId && (
                      <Link to="/dossiers/$id" params={{ id: flash.dossierId }} className="ml-2 text-dim underline hover:text-mint">
                        {t('открыть')}
                      </Link>
                    )}
                  </span>
                )}
                {scans.length > 1 && <span className="font-mono text-[11px] text-dim">{index! + 1} / {scans.length}</span>}
                <div className="flex items-center gap-1">
                  <ToolButton title={t('Повернуть против часовой стрелки')} onClick={() => setRotation((r) => r - 90)}>
                    <RotateCcw size={16} />
                  </ToolButton>
                  <ToolButton title={t('Повернуть по часовой стрелке')} onClick={() => setRotation((r) => r + 90)}>
                    <RotateCw size={16} />
                  </ToolButton>
                  <span className="mx-1 h-4 w-px bg-line" />
                  <ToolButton title={deg ? t('Сохранить в медиа досье (с поворотом)') : t('Сохранить в медиа досье')} disabled={busy || !natural} onClick={() => setSaveOpen(true)}>
                    <FolderPlus size={16} />
                  </ToolButton>
                  <ToolButton title={deg ? t('Сохранить в файл (с поворотом)') : t('Сохранить в файл')} disabled={busy} onClick={() => save(scan)}>
                    <Download size={16} />
                  </ToolButton>
                  <ToolButton title={t('Скопировать изображение в буфер обмена')} disabled={busy} onClick={() => copy(scan)}>
                    {flash?.ok && flash.text === t('Скопировано') ? <Check size={16} className="text-mint" /> : <Copy size={16} />}
                  </ToolButton>
                  <a href={scan.src} target="_blank" rel="noreferrer" title={t('Открыть в новой вкладке')} className={TOOL_CLASS}>
                    <ExternalLink size={16} />
                  </a>
                  <span className="mx-1 h-4 w-px bg-line" />
                  <RDialog.Close className={TOOL_CLASS} aria-label={t('Закрыть')} title={t('Закрыть (Esc)')}>
                    <X size={18} />
                  </RDialog.Close>
                </div>
              </header>
              {/* Клик по полю вокруг картинки закрывает окно. */}
              <div
                ref={setField}
                className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4"
                onClick={(e) => e.target === e.currentTarget && onIndex(null)}
              >
                {!natural && <Spinner className="absolute size-7" />}
                <img
                  key={scan.src}
                  src={scan.src}
                  alt={imageLabel(scan.field, m)}
                  onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                  style={imgStyle}
                  className={clsx(
                    'max-h-full max-w-full shrink-0 rounded-md object-contain shadow-glow-sm transition-transform duration-200',
                    !natural && 'opacity-0',
                  )}
                />
                {scans.length > 1 && (
                  <>
                    <NavButton side="left" onClick={() => step(-1)} />
                    <NavButton side="right" onClick={() => step(1)} />
                  </>
                )}
              </div>
              <SaveScanDialog
                open={saveOpen}
                onOpenChange={setSaveOpen}
                image={() => mediaDataUrl(scan)}
                field={scan.field}
                caption={scan.field === PHOTOS_FIELD ? '' : [doctypeLabel(m?.doctype), m?.docnum].filter(Boolean).join(' ')}
                personGuess={scan.person ?? m?.personName ?? ''}
                scanId={scan.id}
                leak={scan.leak}
                lastDossierId={lastDossierId}
                onSaved={(d) => {
                  setLastDossierId(d.id);
                  setFlash({ ok: true, text: t('Сохранено в досье «{title}»', { title: d.title }), dossierId: d.id });
                }}
              />
            </>
          )}
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

const TOOL_CLASS =
  'grid size-8 cursor-pointer place-items-center rounded-md text-dim transition hover:bg-mint/10 hover:text-mint disabled:cursor-wait disabled:opacity-50';

function ToolButton({ title, onClick, disabled, children }: { title: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" title={title} aria-label={title} onClick={onClick} disabled={disabled} className={TOOL_CLASS}>
      {children}
    </button>
  );
}

function NavButton({ side, onClick }: { side: 'left' | 'right'; onClick: () => void }) {
  const Icon = side === 'left' ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      onClick={onClick}
      title={side === 'left' ? t('Предыдущее изображение (←)') : t('Следующее изображение (→)')}
      className={clsx(
        'absolute top-1/2 grid size-10 -translate-y-1/2 cursor-pointer place-items-center rounded-full border border-line bg-panel/80 text-dim transition hover:border-mint hover:text-mint',
        side === 'left' ? 'left-4' : 'right-4',
      )}
    >
      <Icon size={20} />
    </button>
  );
}
