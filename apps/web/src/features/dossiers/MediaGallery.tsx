import { useState } from 'react';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, rectSortingStrategy, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import Lightbox from 'yet-another-react-lightbox';
import Captions from 'yet-another-react-lightbox/plugins/captions';
import 'yet-another-react-lightbox/styles.css';
import 'yet-another-react-lightbox/plugins/captions.css';
import { FileText, GripVertical, Pencil, Play, Star } from 'lucide-react';
import clsx from 'clsx';
import { DRIVE_EMBED_RE, isLocalPdf, isPdfMedia, type DossierItem } from '@ft/shared';
import { SourceBadge } from '../../components/SourceBadge.tsx';
import { ConfirmDeleteBtn, Dialog } from '../../components/ui.tsx';
import { PdfFrame, PdfThumb } from '../../components/PdfPreview.tsx';
import { t } from '../../lib/i18n.ts';
import { albumLabel } from './labels.ts';
import { showOrder, type SaveOrder } from './order.ts';

type Media = Extract<DossierItem, { type: 'media' }>;

/**
 * Сетка медиа досье: перетаскивание меняет порядок, клик открывает просмотр,
 * группировка по альбомам. Загрузка в S3 появится вместе с адаптером хранилища.
 */
export function MediaGallery({
  items, editable, coverUrl, onReorder, onRemove, onCover, onEdit,
}: {
  items: Media[];
  editable: boolean;
  coverUrl: string | null;
  onReorder: SaveOrder;
  onRemove: (id: string) => void;
  onCover: (url: string) => void;
  /** Правка подписи, альбома и источника (сама картинка не меняется). */
  onEdit: (m: Media) => void;
}) {
  const [order, setOrder] = useState<string[] | null>(null);
  const [open, setOpen] = useState(-1);
  const [video, setVideo] = useState<Media | null>(null);
  const [pdf, setPdf] = useState<Media | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const byId = new Map(items.map((m) => [m.id, m]));
  // Местный порядок после перетаскивания; файлы, добавленные позже, в нём ещё не значатся — они идут в конец.
  const ids = order ? [...order.filter((id) => byId.has(id)), ...items.filter((m) => !order.includes(m.id)).map((m) => m.id)] : items.map((m) => m.id);
  const sorted = ids.map((id) => byId.get(id)!);
  // В просмотр картинок (Lightbox) идут только картинки: у видео и PDF свои окна.
  const images = sorted.filter((m) => !m.embedUrl && !isPdfMedia(m));

  function onDragEnd(e: DragEndEvent) {
    if (!e.over || e.active.id === e.over.id) return;
    const next = arrayMove(ids, ids.indexOf(String(e.active.id)), ids.indexOf(String(e.over.id)));
    showOrder(next, setOrder, onReorder);
  }

  return (
    <>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={ids} strategy={rectSortingStrategy}>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
            {sorted.map((m) => (
              <Tile
                key={m.id}
                m={m}
                editable={editable}
                isCover={m.url === coverUrl}
                onOpen={() => (m.embedUrl ? setVideo(m) : isLocalPdf(m) ? setPdf(m) : setOpen(images.indexOf(m)))}
                onRemove={() => onRemove(m.id)}
                onCover={() => onCover(m.url)}
                onEdit={() => onEdit(m)}
              />
            ))}
          </div>
        </SortableContext>
      </DndContext>
      <Lightbox
        open={open >= 0}
        index={open}
        close={() => setOpen(-1)}
        plugins={[Captions]}
        slides={images.map((m) => ({ src: m.url, title: m.caption, description: m.album && albumLabel(m.album) }))}
        styles={{ container: { backgroundColor: 'var(--ft-lightbox)' } }}
      />
      {/* Видео: встраиваемый плеер (Гугл-диск) — iframe в окне, Lightbox работает только с картинками и прямыми файлами. */}
      <Dialog open={!!video} onOpenChange={(v) => !v && setVideo(null)} title={video?.caption || (video && isPdfMedia(video) ? 'PDF' : t('Видео'))} wide>
        {/* Адрес проверен схемой при сохранении; здесь — ещё раз, на случай старых или пришедших в обход данных. */}
        {video?.embedUrl && DRIVE_EMBED_RE.test(video.embedUrl) && <iframe src={video.embedUrl} title={video.caption ?? t('Видео')} allow="autoplay; fullscreen" allowFullScreen className="aspect-video w-full rounded-lg border border-line bg-bg" />}
      </Dialog>
      {/* Встроенный PDF — просмотрщиком браузера. */}
      <Dialog open={!!pdf} onOpenChange={(v) => !v && setPdf(null)} title={pdf?.caption || 'PDF'} wide>
        {pdf && <PdfFrame url={pdf.url} title={pdf.caption ?? 'PDF'} />}
      </Dialog>
    </>
  );
}

function Tile({
  m, editable, isCover, onOpen, onRemove, onCover, onEdit,
}: { m: Media; editable: boolean; isCover: boolean; onOpen: () => void; onRemove: () => void; onCover: () => void; onEdit: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: m.id, disabled: !editable });
  const doc = isPdfMedia(m);
  // Встроенный PDF (и PDF из хранилища сервера) картинкой не показать; у PDF с Гугл-диска есть миниатюра первой страницы.
  const embedded = isLocalPdf(m);
  return (
    <figure
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={clsx(
        'group relative overflow-hidden rounded-xl border border-line-soft bg-bg-soft',
        isDragging && 'z-10 border-mint shadow-glow',
      )}
    >
      <button
        onClick={onOpen}
        className={clsx('relative block aspect-[4/3] w-full', m.embedUrl || doc ? 'cursor-pointer' : 'cursor-zoom-in')}
        title={doc ? t('Открыть документ') : m.embedUrl ? t('Воспроизвести') : undefined}
      >
        {embedded ? <PdfThumb className="size-full" /> : <img src={m.url} alt={m.caption ?? ''} className="size-full object-cover" draggable={false} />}
        {m.embedUrl && (
          <span className="absolute inset-0 grid place-items-center">
            <span className="grid size-10 place-items-center rounded-full border border-mint/60 bg-bg/70 text-mint">
              {doc ? <FileText size={18} /> : <Play size={18} fill="currentColor" />}
            </span>
          </span>
        )}
      </button>
      <figcaption className="flex items-center gap-2 px-2.5 py-2">
        <span className="min-w-0 flex-1 truncate text-xs text-dim">{m.caption ?? '—'}</span>
        <SourceBadge source={m.source} />
      </figcaption>
      {m.album && <span className="absolute left-2 top-2 rounded bg-bg/70 px-1.5 font-mono text-[10px] text-mint">{albumLabel(m.album)}</span>}
      {editable && (
        // Пока удаление ждёт второго нажатия (data-armed), кнопки видны и без наведения.
        <div className="absolute right-2 top-2 flex gap-1 opacity-0 transition group-hover:opacity-100 has-[[data-armed]]:opacity-100">
          {/* Обложкой может быть только картинка. */}
          {!embedded && (
            <button onClick={onCover} title={t('Сделать обложкой')} className={clsx('grid size-7 cursor-pointer place-items-center rounded bg-bg/70', isCover ? 'text-mint' : 'text-dim hover:text-mint')}>
              <Star size={13} fill={isCover ? 'currentColor' : 'none'} />
            </button>
          )}
          <button onClick={onEdit} title={t('Править')} className="grid size-7 cursor-pointer place-items-center rounded bg-bg/70 text-dim hover:text-mint">
            <Pencil size={13} />
          </button>
          <span {...attributes} {...listeners} title={t('Перетащить')} className="grid size-7 cursor-grab place-items-center rounded bg-bg/70 text-dim hover:text-mint">
            <GripVertical size={13} />
          </span>
          {/* Удаление в два нажатия, как у атрибутов: корзина → «?» → удаление. Видимостью управляет ряд кнопок. */}
          <ConfirmDeleteBtn onConfirm={onRemove} className="!size-7 rounded bg-bg/70 !text-dim !opacity-100 hover:!text-danger" />
        </div>
      )}
    </figure>
  );
}
