import { useMemo } from 'react';
import clsx from 'clsx';
import { Gauge, X } from 'lucide-react';
import { PINDEX_CLASSES, listFillInk, pindexClassColor, pindexColor, type PindexSearchJobView, type SearchPindex, type TgComment } from '@ft/shared';
import { Button, Spinner } from '../../components/ui.tsx';
import { locale, t } from '../../lib/i18n.ts';
import { pindexMark, signed, type PindexMark } from './pindexFilter.ts';

/** Цветной квадрат оценки; без оценки — пустой. */
function Marker({ mark }: { mark: PindexMark }) {
  return (
    <span
      aria-hidden
      className={clsx('size-3 shrink-0 rounded-sm border', mark === null ? 'border-dashed border-mute' : 'border-text/20')}
      style={mark === null ? undefined : { background: pindexClassColor(mark) }}
    />
  );
}

/** Оценка одного комментария — рядом с его группой. */
export function PindexBadge({ mark }: { mark: number }) {
  const color = pindexClassColor(mark);
  return (
    <span title={t('Оценка PIndex этого комментария')} className="rounded-md px-1.5 font-mono text-[11px] font-bold leading-5" style={{ background: color, color: listFillInk(color) }}>
      {signed(mark)}
    </span>
  );
}

/** Рассчитанный PIndex: сумма и сколько комментариев с каждой оценкой; щелчок по оценке — фильтр, можно отметить несколько. */
export function PindexPanel({ pindex, comments, picked, onChange }: {
  pindex: SearchPindex;
  comments: TgComment[];
  picked: ReadonlySet<PindexMark>;
  onChange: (next: Set<PindexMark>) => void;
}) {
  const counts = useMemo(() => {
    const m = new Map<PindexMark, number>();
    for (const c of comments) {
      const k = pindexMark(pindex, c);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  }, [pindex, comments]);
  const toggle = (mark: PindexMark) => {
    const next = new Set(picked);
    if (!next.delete(mark)) next.add(mark);
    onChange(next);
  };
  const total = pindexColor(String(pindex.sum))!;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-line-soft bg-panel px-3 py-2">
      <span
        className="flex items-center gap-2 font-mono text-xs text-dim"
        title={t('Сумма оценок всех комментариев. Оценка усиливается, если комментарий написан в группе, помеченной цветом')}
      >
        <Gauge size={14} className="text-mint" aria-hidden />
        PIndex
        <span className="rounded-md px-1.5 font-bold leading-5" style={{ background: total, color: listFillInk(total) }}>
          {signed(pindex.sum, Math.abs(pindex.sum).toLocaleString(locale()))}
        </span>
      </span>
      <div role="group" aria-label={t('Фильтр по оценке PIndex')} className="flex flex-wrap items-center gap-1.5">
        {[...PINDEX_CLASSES, null].map((mark) => {
          const n = counts.get(mark) ?? 0;
          const on = picked.has(mark);
          return (
            <button
              key={String(mark)}
              type="button"
              aria-pressed={on}
              disabled={!n && !on}
              onClick={() => toggle(mark)}
              title={mark === null ? t('Короткие тексты, сообщения без текста и те, в оценке которых модель не уверена') : t('Показать комментарии с этой оценкой')}
              className={clsx(
                'flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 font-mono text-xs transition disabled:cursor-default disabled:opacity-35',
                on ? 'border-mint/60 bg-mint/15 text-mint' : 'border-line-soft text-dim enabled:hover:border-mint/50 enabled:hover:text-mint',
              )}
            >
              <Marker mark={mark} />
              <span className={mark === null ? undefined : 'font-bold'}>{mark === null ? t('без оценки') : signed(mark)}</span>
              <span className="text-mute">· {n}</span>
            </button>
          );
        })}
        {picked.size > 0 && (
          <button type="button" onClick={() => onChange(new Set())} title={t('Сбросить фильтр')} aria-label={t('Сбросить фильтр')} className="grid size-7 cursor-pointer place-items-center text-mute hover:text-mint">
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

/** Ход расчёта по этому результату. */
export function PindexProgress({ job, cancelling, onCancel }: { job: PindexSearchJobView; cancelling: boolean; onCancel: () => void }) {
  return (
    <div role="status" className="flex items-center gap-3 rounded-xl border border-line-soft bg-panel px-3 py-1.5 font-mono text-xs text-dim">
      <Spinner />
      {job.state === 'queued' ? t('PIndex: ждёт воркера') : t('PIndex: оценено комментариев {done} из {total}', { done: job.done, total: job.total })}
      {cancelling
        ? <span className="text-mute">{t('отменяется…')}</span>
        : <Button size="sm" variant="ghost" onClick={onCancel}>{t('Отмена')}</Button>}
    </div>
  );
}
