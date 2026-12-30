import { createPortal } from 'react-dom';
import * as DM from '@radix-ui/react-dropdown-menu';
import type { ReactNode } from 'react';
import { MenuItems, type MenuItem } from '../../components/ActionsMenu.tsx';

export type CellMenuItem = MenuItem;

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
          <MenuItems items={items} />
          {extra && <DM.Separator className="my-1 h-px bg-line-soft" />}
          {extra}
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}
