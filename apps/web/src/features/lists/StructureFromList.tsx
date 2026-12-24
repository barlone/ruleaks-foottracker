import { useState } from 'react';
import { Table2 } from 'lucide-react';
import { LIST_MAX_COLUMNS, applyListTemplate, listTemplateColumns, type ListColumn } from '@ft/shared';
import { Button, Dialog, Empty, Input, Spinner } from '../../components/ui.tsx';
import { errorText } from '../../lib/errors.ts';
import { locale, t, tn } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';
import { StructureModeSwitch } from './StructureTemplates.tsx';
import { columnTitle } from './lists.ts';

// «Взять структуру из списка…»: колонки другого списка, который пользователь может читать, — без данных. Правила те же,
// что у шаблона (applyListTemplate): результат попадает в черновик, совпавшие колонки сохраняют свой id и данные.

/** columns — структура на экране (с несохранёнными правками) списка listId. */
export function StructureFromListButton({ listId, columns, onApply }: {
  listId: string;
  columns: ListColumn[];
  onApply: (columns: ListColumn[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'replace' | 'append'>('replace');
  const [filter, setFilter] = useState('');
  const lists = trpc.lists.list.useQuery({ scope: 'all' }, { enabled: open });

  const others = lists.data?.filter((x) => x.id !== listId && listTemplateColumns(x).length > 0);
  const needle = filter.trim().toLowerCase();
  const shown = others?.filter((x) => x.title.toLowerCase().includes(needle));

  return (
    <>
      <Button
        title={t('Названия, типы и порядок колонок другого списка, без данных')}
        onClick={() => {
          setMode('replace');
          setFilter('');
          setOpen(true);
        }}
      >
        <Table2 size={16} /> {t('Взять структуру из списка…')}
      </Button>

      <Dialog open={open} onOpenChange={setOpen} title={t('Взять структуру из списка')}>
        <div className="space-y-4">
          {columns.length > 0 && !!others?.length && (
            <StructureModeSwitch
              value={mode}
              onChange={setMode}
              hint={mode === 'replace'
                ? t('Колонки будут как в выбранном списке. Колонки с теми же названием и типом сохранят данные, остальные удалятся.')
                : t('Нынешние колонки останутся, в конец добавятся те колонки выбранного списка, которых ещё нет.')}
            />
          )}
          {!!others?.length && (
            <Input autoFocus value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('Название содержит…')} />
          )}
          {lists.isLoading && <Spinner />}
          {lists.error && <Empty>{errorText(lists.error)}</Empty>}
          {others?.length === 0 && <p className="text-sm text-mute">{t('Других списков с колонками нет.')}</p>}
          {!!others?.length && !shown?.length && <p className="text-sm text-mute">{t('Ничего не найдено')}</p>}
          {!!shown?.length && (
            <ul className="max-h-[50vh] space-y-1.5 overflow-y-auto">
              {shown.map((x) => {
                const names = listTemplateColumns(x).map(columnTitle).join(', ');
                const next = applyListTemplate(columns, x, mode, columnTitle);
                const tooMany = next.length > LIST_MAX_COLUMNS;
                return (
                  <li key={x.id}>
                    <button
                      type="button"
                      disabled={tooMany}
                      title={tooMany ? t('Получится больше {n} колонок', { n: LIST_MAX_COLUMNS }) : names}
                      className="w-full cursor-pointer rounded-lg border border-line px-3 py-2 text-left transition hover:border-mint/40 disabled:cursor-not-allowed disabled:opacity-60"
                      onClick={() => {
                        onApply(next);
                        setOpen(false);
                      }}
                    >
                      <div className="truncate text-sm font-semibold">{x.title}</div>
                      <div className="truncate text-xs text-dim">{names}</div>
                      <div className="truncate font-mono text-[11px] text-mute">
                        {new Date(x.updatedAt).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })}
                        {' · '}
                        {x.columns.length} {tn(x.columns.length, 'колонка|колонки|колонок')}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Dialog>
    </>
  );
}
