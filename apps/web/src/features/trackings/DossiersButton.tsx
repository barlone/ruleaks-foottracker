import * as DM from '@radix-ui/react-dropdown-menu';
import { Link } from '@tanstack/react-router';
import clsx from 'clsx';
import { FolderOpen, User, Users } from 'lucide-react';
import { t } from '../../lib/i18n.ts';
import type { RouterOutputs } from '../../lib/trpc.ts';

/** Переход в досье, где записан отслеживаемый ID: одно — сразу в него, несколько — список на выбор, нет — ничего. */
export function DossiersButton({ dossiers, className }: { dossiers: RouterOutputs['trackings']['list'][number]['dossiers']; className: string }) {
  const [first] = dossiers;
  if (!first) return null;
  if (dossiers.length === 1) {
    const title = t('Открыть досье «{title}»', { title: first.title });
    return (
      <Link to="/dossiers/$id" params={{ id: first.id }} title={title} aria-label={title} className={clsx(className, '!text-mint')}>
        <FolderOpen size={15} />
      </Link>
    );
  }
  const title = t('Досье с этим Telegram ID: {n}', { n: dossiers.length });
  return (
    <DM.Root modal={false}>
      <DM.Trigger title={title} aria-label={title} className={clsx(className, 'relative !text-mint outline-none focus-visible:bg-mint/10 data-[state=open]:bg-mint/10')}>
        <FolderOpen size={15} />
        <span className="absolute -right-0.5 -top-0.5 font-mono text-[9px] font-bold leading-none">{dossiers.length}</span>
      </DM.Trigger>
      <DM.Portal>
        <DM.Content
          align="end"
          sideOffset={4}
          collisionPadding={8}
          className="z-[80] max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-96 overflow-auto rounded-lg border border-line bg-panel p-1 shadow-glow-sm"
        >
          {dossiers.map((d) => {
            const Icon = d.kind === 'group' ? Users : User;
            return (
              <DM.Item key={d.id} asChild textValue={d.title}>
                <Link
                  to="/dossiers/$id"
                  params={{ id: d.id }}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none data-[highlighted]:bg-mint/10"
                >
                  <Icon size={14} className="shrink-0 text-mint" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{d.title}</span>
                </Link>
              </DM.Item>
            );
          })}
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}
