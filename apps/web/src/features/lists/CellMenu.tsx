import { createPortal } from 'react-dom';
import * as DM from '@radix-ui/react-dropdown-menu';
import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

export interface CellMenuItem {
  label: string;
  icon: LucideIcon;
  /** Подсказка справа — сочетание клавиш или почему пункт недоступен. */
  hint?: string;
  disabled?: boolean;
  onSelect: () => void;
}

/**
 * Контекстное меню ячейки в точке щелчка. Обычное выпадающее меню Radix с невидимой точкой вместо кнопки: клавиатура,
 * Esc, щелчок мимо и край экрана — его. Точка лежит в body: fixed внутри предка с transform считается не от окна.
 */
export function CellMenu({ x, y, items, extra, onClose, onReturnFocus }: {
  x: number;
  y: number;
  items: CellMenuItem[];
  /** Под пунктами, за чертой (палитра заливки). */
  extra?: ReactNode;
  onClose: () => void;
  /** Меню закрылось, а фокус никуда не ушёл — вернуть его таблице. */
  onReturnFocus: () => void;
}) {
  return (
    <DM.Root open modal={false} onOpenChange={(open) => !open && onClose()}>
      {createPortal(<DM.Trigger asChild><span aria-hidden className="pointer-events-none fixed size-0" style={{ left: x, top: y }} /></DM.Trigger>, document.body)}
      <DM.Portal>
        <DM.Content
          align="start"
          // Не под самым указателем: там, где меню открывается по нажатию (macOS, Linux), отпускание кнопки выбрало бы первый пункт.
          sideOffset={4}
          alignOffset={4}
          collisionPadding={8}
          onContextMenu={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (document.activeElement === document.body) onReturnFocus();
          }}
          className="z-[80] min-w-44 rounded-lg border border-line bg-panel p-1 shadow-glow-sm"
        >
          {items.map(({ label, icon: Icon, hint, disabled, onSelect }, i) => (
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
          ))}
          {extra && <DM.Separator className="my-1 h-px bg-line-soft" />}
          {extra}
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}
