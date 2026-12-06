import * as DM from '@radix-ui/react-dropdown-menu';
import clsx from 'clsx';
import { Check, ChevronDown, type LucideIcon } from 'lucide-react';

// Выпадающий список с глифом у каждого пункта — вместо <select> там, где выбирают тип атрибута: в пункте нативного
// списка картинку не нарисовать. Тот же вид, что у Select из ui.tsx; клавиатура и поиск по первым буквам — Radix.

export interface GlyphOption {
  value: string;
  label: string;
  icon?: LucideIcon | null;
  disabled?: boolean;
}

/** Пункт списка: вариант, разделитель или подпись группы. */
export type GlyphItem = GlyphOption | { separator: true } | { group: string };

const isOption = (x: GlyphItem): x is GlyphOption => 'value' in x;

export function GlyphSelect({
  value, onChange, items, placeholder, className, disabled, title,
}: {
  value: string;
  onChange: (value: string) => void;
  items: GlyphItem[];
  /** Что показать, когда значение не найдено среди пунктов. */
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  title?: string;
}) {
  const current = items.find((x): x is GlyphOption => isOption(x) && x.value === value);
  const Icon = current?.icon;
  return (
    <DM.Root modal={false}>
      <DM.Trigger
        disabled={disabled}
        title={title}
        className={clsx(
          'flex h-10 min-w-0 cursor-pointer items-center gap-2 rounded-lg border border-line bg-bg-soft px-3 text-left text-sm text-text outline-none',
          'focus-visible:border-mint/70 data-[state=open]:border-mint/70 disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
      >
        {Icon && <Icon size={14} className="shrink-0 text-mint" aria-hidden />}
        <span className={clsx('min-w-0 flex-1 truncate', !current && 'text-mute')}>{current?.label ?? placeholder ?? ''}</span>
        <ChevronDown size={14} className="shrink-0 text-dim" aria-hidden />
      </DM.Trigger>
      <DM.Portal>
        <DM.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="z-[80] max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-[var(--radix-dropdown-menu-trigger-width)] overflow-auto rounded-lg border border-line bg-panel p-1 shadow-glow-sm"
        >
          <DM.RadioGroup value={value} onValueChange={onChange}>
            {items.map((x, i) => {
              if ('separator' in x) return <DM.Separator key={`s${i}`} className="my-1 h-px bg-line-soft" />;
              if ('group' in x) return <DM.Label key={`g${i}`} className="px-2 pb-0.5 pt-1.5 font-mono text-[10px] uppercase tracking-wider text-mute">{x.group}</DM.Label>;
              const ItemIcon = x.icon;
              return (
                <DM.RadioItem
                  key={x.value}
                  value={x.value}
                  disabled={x.disabled}
                  textValue={x.label}
                  className={clsx(
                    'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none',
                    'data-[highlighted]:bg-mint/10 data-[state=checked]:text-mint data-[disabled]:cursor-default data-[disabled]:opacity-40',
                  )}
                >
                  <span className="grid w-4 shrink-0 place-items-center text-mint">{ItemIcon && <ItemIcon size={14} aria-hidden />}</span>
                  <span className="min-w-0 flex-1 truncate">{x.label}</span>
                  <DM.ItemIndicator><Check size={13} aria-hidden /></DM.ItemIndicator>
                </DM.RadioItem>
              );
            })}
          </DM.RadioGroup>
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}
