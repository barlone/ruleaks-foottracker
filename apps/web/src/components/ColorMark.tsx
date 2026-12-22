import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { TAG_COLORS } from '@ft/shared';
import { t } from '../lib/i18n.ts';

/**
 * Круг-маркер: пустой контур, пока цвет не выбран, иначе залит цветом. По нажатию — палитра (цвета тегов + свой
 * цвет + «без цвета»). Без права правки — только показ.
 */
export function ColorMark({ value, editable, onChange, className }: {
  value: string | undefined;
  editable: boolean;
  onChange: (color: string | undefined) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  // Свой цвет: пока его водят по системной палитре, меняется только образец; записывается он, когда палитру закрыли.
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const applyDraft = useRef(() => {});
  applyDraft.current = () => {
    setDraft(null);
    setOpen(false);
    if (draft && draft !== value) onChange(draft);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) applyDraft.current();
    };
    // onChange у React — это событие input, на каждое движение; закрытие палитры сообщает только родное change.
    const el = input.current;
    const onPicked = () => applyDraft.current();
    el?.addEventListener('change', onPicked);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setDraft(null);
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      el?.removeEventListener('change', onPicked);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!editable && !value) return null;
  const own = draft ?? (value && !TAG_COLORS.includes(value as (typeof TAG_COLORS)[number]) ? value : undefined);
  const pick = (c: string | undefined) => {
    setDraft(null);
    setOpen(false);
    if (c !== value) onChange(c);
  };

  return (
    <div ref={ref} className={clsx('relative flex items-center', className)}>
      <button
        type="button"
        disabled={!editable}
        onClick={() => (open ? applyDraft.current() : setOpen(true))}
        title={editable ? (value ? t('Изменить цвет метки') : t('Пометить цветом')) : undefined}
        // Пустой круг виден только при наведении на строку (как «править» и «удалить») и пока открыта палитра.
        className={clsx(
          'size-3.5 shrink-0 rounded-full border transition',
          editable && 'cursor-pointer hover:scale-110',
          value ? 'border-text/20' : 'border-text/40',
          !value && !open && 'opacity-0 group-hover:opacity-100',
        )}
        style={value ? { background: value } : undefined}
      />
      {open && (
        <div className="absolute right-0 top-full z-20 mt-1.5 grid w-[7.5rem] grid-cols-4 gap-1.5 rounded-lg border border-line bg-panel p-2 shadow-glow-sm">
          {TAG_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => pick(c)}
              title={c}
              className={clsx('size-6 cursor-pointer rounded-md border border-text/25 transition hover:scale-110', value === c && 'ring-2 ring-mint ring-offset-2 ring-offset-panel')}
              style={{ background: c }}
            />
          ))}
          <label
            title={t('Свой цвет')}
            className={clsx(
              'relative size-6 cursor-pointer rounded-md border border-dashed border-text/40',
              own && 'ring-2 ring-mint ring-offset-2 ring-offset-panel',
            )}
            style={own ? { background: own } : undefined}
          >
            <input ref={input} type="color" value={draft ?? value ?? '#2ee0ac'} onChange={(e) => setDraft(e.target.value)} className="absolute inset-0 cursor-pointer opacity-0" />
          </label>
          <button
            type="button"
            onClick={() => pick(undefined)}
            title={t('Сбросить цвет')}
            // Всегда в правом нижнем углу палитры, что бы ни стояло перед ней.
            className="col-start-4 grid size-6 cursor-pointer place-items-center rounded-md border border-text/25 text-dim transition hover:text-danger"
          >
            <X size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
