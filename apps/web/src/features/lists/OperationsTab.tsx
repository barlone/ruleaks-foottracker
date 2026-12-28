import { useState } from 'react';
import clsx from 'clsx';
import { ArrowDownAZ, CopyMinus, Gauge, PaintBucket } from 'lucide-react';
import { pindexActive } from '@ft/shared';
import { Empty, Spinner } from '../../components/ui.tsx';
import { t } from '../../lib/i18n.ts';
import { DedupeOperation } from './DedupeOperation.tsx';
import { FillOperation } from './FillOperation.tsx';
import { PindexOperation } from './PindexOperation.tsx';
import { SortOperation } from './SortOperation.tsx';
import { pindexUnavailable, usePindexListState } from './usePindexList.ts';
import type { ListData } from './lists.ts';

// Вкладка «Операции»: слева — перечень действий над всеми строками списка, справа — настройки выбранного.
// Новая операция — строка в OPERATIONS и её компонент настроек.

const OPERATIONS = [
  { id: 'dedupe', label: 'Дедупликация', hint: 'убрать повторы значений в колонке', icon: CopyMinus, Settings: DedupeOperation },
  { id: 'sort', label: 'Сортировка', hint: 'расставить строки по значениям колонок', icon: ArrowDownAZ, Settings: SortOperation },
  { id: 'fill', label: 'Заливка цветом по условию', hint: 'покрасить ячейки колонки или снять цвет', icon: PaintBucket, Settings: FillOperation },
  { id: 'pindex', label: 'Расчет PIndex', hint: 'оценить комментарии по Telegram ID', icon: Gauge, Settings: PindexOperation },
] as const;

export function OperationsTab({ list, editable, checked }: {
  list: ListData;
  editable: boolean;
  /** Строки, отмеченные чекбоксами на вкладке «Данные». */
  checked: ReadonlySet<string>;
}) {
  const [opId, setOpId] = useState<(typeof OPERATIONS)[number]['id']>('dedupe');
  // Расчёт PIndex доступен, если в списке есть нужные колонки, а на связи — воркер, который это умеет.
  const pindex = usePindexListState(editable, 15_000);
  const job = pindex.data?.job;
  const running = pindexActive(job) && job?.listId === list.id;
  const whyNot = !editable ? null : pindexUnavailable(list, pindex.data);
  const locked = (id: string) => id === 'pindex' && editable && !running && (!!whyNot || pindex.data === undefined);
  const { Settings } = OPERATIONS.find((o) => o.id === opId)!;
  return (
    <div className="flex h-full min-h-0">
      <nav aria-label={t('Операции')} className="w-64 shrink-0 space-y-1 overflow-auto border-r border-line py-5 pl-6 pr-4">
        {OPERATIONS.map(({ id, label, hint, icon: Icon }) => (
          <button
            key={id}
            type="button"
            aria-current={id === opId}
            disabled={locked(id) && id !== opId}
            onClick={() => setOpId(id)}
            className={clsx(
              'flex w-full cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition disabled:pointer-events-none disabled:opacity-50',
              id === opId ? 'border-mint/50 bg-mint/10 text-mint' : 'border-transparent text-dim hover:bg-mint/5 hover:text-text',
            )}
          >
            {id === 'pindex' && running ? <Spinner className="mt-0.5 size-4 shrink-0" /> : <Icon size={16} className="mt-0.5 shrink-0" />}
            <span className="min-w-0">
              <span className="block text-sm font-semibold">{t(label)}</span>
              <span className="block text-xs text-mute">{id === 'pindex' && whyNot && !running ? whyNot : t(hint)}</span>
            </span>
          </button>
        ))}
      </nav>
      <div className="min-w-0 flex-1 overflow-auto py-5 pl-6 pr-[30px]">
        {!editable ? <Empty>{t('Операции меняют список — нужны права на его правку')}</Empty>
          : !list.rows.length ? <Empty>{t('Список пуст')}</Empty>
          : <Settings list={list} checked={checked} />}
      </div>
    </div>
  );
}
