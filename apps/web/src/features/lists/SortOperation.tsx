import { useState } from 'react';
import { ArrowDownAZ, ArrowUp, Plus, X } from 'lucide-react';
import { isListDateType, type ListSortKey } from '@ft/shared';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { Button, Empty, Field, Select } from '../../components/ui.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';
import { t } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';
import { columnTitle, useListOperation, type ListData } from './lists.ts';

// Сортировка: колонки по старшинству, у каждой — направление. Новый порядок строк сохраняется в списке.

/** Подписи направлений: по возрастанию, по убыванию. */
function directions(type: string): [string, string] {
  if (type === 'flag') return [t('сначала неотмеченные'), t('сначала отмеченные')];
  if (isListDateType(type)) return [t('сначала ранние'), t('сначала поздние')];
  return [t('по возрастанию (А → Я, 0 → 9)'), t('по убыванию (Я → А, 9 → 0)')];
}

export function SortOperation({ list }: { list: ListData }) {
  const { running, run } = useListOperation(list.id);
  const sort = trpc.lists.sort.useMutation();
  const [picked, setPicked] = useState<ListSortKey[] | null>(null);

  const first = list.columns[0];
  if (!first) return <Empty>{t('Структура списка не задана')}</Empty>;

  // Колонку могли удалить из структуры, пока настраивали.
  const kept = (picked ?? []).filter((k) => list.columns.some((c) => c.id === k.columnId));
  const keys = kept.length ? kept : [{ columnId: first.id, desc: false }];
  const free = list.columns.filter((c) => !keys.some((k) => k.columnId === c.id));
  const change = (i: number, patch: Partial<ListSortKey>) => setPicked(keys.map((k, j) => (j === i ? { ...k, ...patch } : k)));
  const raise = (i: number) => setPicked(keys.map((k, j) => (j === i - 1 ? keys[i]! : j === i ? keys[i - 1]! : k)));

  const onRun = async () => {
    if (await run(() => sort.mutateAsync({ id: list.id, version: list.version, op: { keys } }))) toast(t('Список отсортирован'));
  };

  return (
    <div className="max-w-4xl space-y-5">
      <p className="text-sm text-dim">
        {t('Строки списка встают в новом порядке, и он сохраняется — прежний порядок восстановить нельзя. Даты сравниваются как даты, числа — как числа, регистр букв не важен. Строки, где значения нет, — в конце.')}
      </p>

      <Field group label={t('Сортировать по колонкам')} hint={keys.length > 1 ? t('Следующая колонка расставляет строки, у которых значения предыдущих одинаковы.') : undefined}>
        <div className="rounded-2xl border border-line bg-panel">
          {keys.map((k, i) => {
            const column = list.columns.find((c) => c.id === k.columnId)!;
            const [asc, desc] = directions(column.type);
            return (
              <div key={k.columnId} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line-soft px-3 py-2 last:border-0">
                <span className="w-5 font-mono text-xs text-mute">{i + 1}</span>
                <GlyphSelect
                  value={k.columnId}
                  onChange={(columnId) => change(i, { columnId })}
                  className="h-9! w-72"
                  items={list.columns.filter((c) => c.id === k.columnId || free.includes(c)).map((c) => ({ value: c.id, label: columnTitle(c), icon: attrGlyph(c.type) }))}
                />
                <Select
                  aria-label={`${columnTitle(column)}: ${t('Направление')}`}
                  value={k.desc ? 'desc' : 'asc'}
                  onChange={(e) => change(i, { desc: e.target.value === 'desc' })}
                  className="h-9! w-72"
                >
                  <option value="asc">{asc}</option>
                  <option value="desc">{desc}</option>
                </Select>
                {keys.length > 1 && (
                  <span className="ml-auto flex items-center gap-2">
                    {i > 0 && (
                      <button type="button" onClick={() => raise(i)} title={t('Поднять выше')} aria-label={t('Поднять выше')} className="cursor-pointer text-mute transition hover:text-mint">
                        <ArrowUp size={16} />
                      </button>
                    )}
                    <button type="button" onClick={() => setPicked(keys.filter((_, j) => j !== i))} title={t('Убрать из сортировки')} aria-label={t('Убрать из сортировки')} className="cursor-pointer text-mute transition hover:text-danger">
                      <X size={16} />
                    </button>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </Field>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" disabled={running} onClick={() => void onRun()}>
          <ArrowDownAZ size={16} /> {running ? t('Выполняется…') : t('Отсортировать')}
        </Button>
        {free.length > 0 && (
          <Button onClick={() => setPicked([...keys, { columnId: free[0]!.id, desc: false }])}><Plus size={16} /> {t('Добавить колонку')}</Button>
        )}
      </div>
    </div>
  );
}
