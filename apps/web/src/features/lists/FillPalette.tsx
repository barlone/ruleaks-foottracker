import { useEffect, useRef, useState } from 'react';
import * as DM from '@radix-ui/react-dropdown-menu';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { LIST_FILL_COLORS } from '@ft/shared';
import { t } from '../../lib/i18n.ts';

const swatch = 'size-6 cursor-pointer rounded-md border border-text/25 outline-none transition data-[highlighted]:scale-110 data-[highlighted]:border-text';
const chosen = 'ring-2 ring-mint ring-offset-2 ring-offset-panel';

/** Часть меню ячейки: выбор цвета заливки. Цвета — пункты меню (клавиатура, закрытие после выбора), последний снимает заливку. */
export function FillPalette({ value, onPick, onClose }: {
  value: string | undefined;
  onPick: (color: string | undefined) => void;
  onClose: () => void;
}) {
  // Свой цвет: пока его водят по системной палитре, меняется только образец; записывается он, когда палитру закрыли
  // (родное событие change; onChange у React — это input, на каждое движение).
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const apply = useRef((_: string) => {});
  apply.current = (color) => {
    onPick(color);
    onClose();
  };
  useEffect(() => {
    const el = input.current;
    const onPicked = () => el && apply.current(el.value);
    el?.addEventListener('change', onPicked);
    return () => el?.removeEventListener('change', onPicked);
  }, []);
  const own = draft ?? (value && !(LIST_FILL_COLORS as readonly string[]).includes(value) ? value : undefined);
  return (
    <DM.Group className="px-2 pb-1.5">
      <DM.Label className="pb-1.5 pt-1 font-mono text-[10px] uppercase tracking-wider text-mute">{t('Залить цветом')}</DM.Label>
      <div className="grid w-fit grid-cols-7 gap-1.5">
        {LIST_FILL_COLORS.map((c) => (
          <DM.Item key={c} onSelect={() => onPick(c)} aria-label={c} title={c} className={clsx(swatch, value === c && chosen)} style={{ background: c }} />
        ))}
        {/* size-full: у поля цвета своя ширина (50px), inset-0 её не меняет — оно накрывало бы соседний крестик. */}
        <label title={t('Свой цвет')} className={clsx('relative size-6 cursor-pointer rounded-md border border-dashed border-text/40', own && chosen)} style={own ? { background: own } : undefined}>
          <input ref={input} type="color" aria-label={t('Свой цвет')} value={own ?? '#2ee0ac'} onChange={(e) => setDraft(e.target.value)} className="absolute inset-0 size-full cursor-pointer opacity-0" />
        </label>
        <DM.Item onSelect={() => onPick(undefined)} disabled={!value} aria-label={t('Без заливки')} title={t('Без заливки')} className={clsx(swatch, 'grid place-items-center text-dim data-[disabled]:cursor-default data-[disabled]:opacity-40')}>
          <X size={12} />
        </DM.Item>
      </div>
    </DM.Group>
  );
}
