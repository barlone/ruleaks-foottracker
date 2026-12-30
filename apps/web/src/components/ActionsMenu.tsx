import * as DM from '@radix-ui/react-dropdown-menu';
import { Ellipsis, type LucideIcon } from 'lucide-react';
import { t } from '../lib/i18n.ts';
import { Button } from './ui.tsx';

export interface MenuItem {
  label: string;
  icon: LucideIcon;
  /** Подсказка справа — сочетание клавиш или почему пункт недоступен. */
  hint?: string;
  disabled?: boolean;
  onSelect: () => void;
}

/** Пункты выпадающего меню: внутри DM.Content. */
export function MenuItems({ items }: { items: MenuItem[] }) {
  return items.map(({ label, icon: Icon, hint, disabled, onSelect }, i) => (
    <DM.Item
      key={`${i}:${label}`}
      disabled={disabled}
      onSelect={onSelect}
      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none data-[highlighted]:bg-mint/10 data-[disabled]:cursor-default data-[disabled]:opacity-40"
    >
      <Icon size={14} className="shrink-0 text-mint" aria-hidden />
      <span className="flex-1">{label}</span>
      {hint && <span className="pl-4 font-mono text-[11px] text-mute">{hint}</span>}
    </DM.Item>
  ));
}

/** Кнопка «⋯» с дополнительными действиями; нет ни одного — нет и кнопки. */
export function ActionsMenu({ items, onOpen }: { items: MenuItem[]; onOpen?: () => void }) {
  if (!items.length) return null;
  return (
    <DM.Root modal={false} onOpenChange={(open) => open && onOpen?.()}>
      <DM.Trigger asChild>
        <Button size="sm" className="px-2!" title={t('Дополнительные действия')} aria-label={t('Дополнительные действия')}>
          <Ellipsis size={15} />
        </Button>
      </DM.Trigger>
      <DM.Portal>
        <DM.Content align="end" sideOffset={4} collisionPadding={8} className="z-[80] min-w-44 rounded-lg border border-line bg-panel p-1 shadow-glow-sm">
          <MenuItems items={items} />
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}
