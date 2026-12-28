import { Link } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { trpc } from '../../lib/trpc.ts';
import { t } from '../../lib/i18n.ts';
import type { ListPlace } from '../lists/lists.ts';

/** Возврат в список, из ячейки которого пришли по «Поиск по атрибуту» или «Поиск в Telegram»: к той же строке и на то же место таблицы. */
export function BackToList({ id, place }: { id: string; place: ListPlace }) {
  // Название — из перечня списков: сам список (до ста тысяч строк) ради него не загружается.
  const l = trpc.lists.list.useQuery({ scope: 'all' }, { select: (all) => all.find((x) => x.id === id)?.title, staleTime: 60_000 });
  return (
    <Link to="/lists/$id" params={{ id }} search={{ tab: 'data', ...place }} className="inline-flex items-center gap-1.5 font-mono text-xs text-mute transition hover:text-mint">
      <ArrowLeft size={13} /> {l.data ? t('в список «{title}»', { title: l.data }) : t('в список')}
    </Link>
  );
}
