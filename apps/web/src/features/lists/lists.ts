import { useMemo, useRef, useState } from 'react';
import { LIST_MAX_ROWS, applyListCells, listColumnTypeLabel, type ListCellEdit, type ListColumn, type ListRow } from '@ft/shared';
import { trpc, type RouterOutputs } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { toast } from '../../lib/toast.ts';
import { locale, t } from '../../lib/i18n.ts';

// Общее для страниц раздела «Списки»: подписи колонок, ширины, правка строк с оптимистичным обновлением.

export type ListData = RouterOutputs['lists']['get'];

/** Подпись типа колонки на языке интерфейса. */
export const columnTypeLabel = (type: string) => t(listColumnTypeLabel(type));

/** Название колонки на языке интерфейса: своё или подпись типа. */
export const columnTitle = (c: Pick<ListColumn, 'title' | 'type'>) => c.title || columnTypeLabel(c.type);

const WIDE = new Set(['names', 'addrs', 'birthaddrs', 'regaddrs', 'liveaddrs', 'works', 'educs', 'infos', 'weblinks', 'text', 'textlist', 'pbnames', 'milunits']);

/** Ширина колонки таблицы данных, px: флаг и метка узкие, ФИО / адреса / текст широкие. */
export const columnWidth = (type: string) => (type === 'flag' || type === 'color' ? 104 : WIDE.has(type) ? 280 : 176);

const ROWS_CHUNK = 2000;
const CELLS_CHUNK = 20_000;

/**
 * Правка строк списка. Кеш списка меняется сразу, запросы уходят на сервер по одному и по порядку (иначе две
 * правки одной ячейки могли бы прийти в обратном порядке); большие вставки режутся на части. Ошибка — сообщение
 * и перезагрузка списка с сервера.
 */
export function useListOps(id: string) {
  const utils = trpc.useUtils();
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const [pending, setPending] = useState(0);

  const ops = useMemo(() => {
    const patch = (fn: (l: ListData) => ListData) => utils.lists.get.setData({ id }, (l) => (l ? fn(l) : l));
    const send = (call: () => Promise<{ version: number; updatedAt: string }>) => {
      setPending((n) => n + 1);
      chain.current = chain.current
        .then(call)
        .then(
          (stamp) => {
            patch((l) => ({ ...l, ...stamp }));
            void utils.lists.list.invalidate();
          },
          (e: unknown) => {
            toast(errorText(e), 'error');
            void utils.lists.get.invalidate({ id });
          },
        )
        .finally(() => setPending((n) => n - 1));
    };
    return {
      /** Новые строки с позиции at (без неё — в конец). */
      addRows(rows: ListRow[], at?: number) {
        if (!rows.length) return;
        patch((l) => {
          const fresh = rows.map((r) => applyListCells({ id: r.id, cells: {} }, Object.entries(r.cells).map(([columnId, value]) => ({ columnId, value })), l.columns));
          const next = [...l.rows];
          next.splice(at ?? next.length, 0, ...fresh);
          return { ...l, rows: next };
        });
        for (let i = 0; i < rows.length; i += ROWS_CHUNK) {
          const chunk = rows.slice(i, i + ROWS_CHUNK);
          send(() => utils.client.lists.addRows.mutate({ id, rows: chunk, at: at === undefined ? undefined : at + i }));
        }
      },
      setCells(cells: ListCellEdit[]) {
        if (!cells.length) return;
        patch((l) => {
          const byRow = new Map<string, ListCellEdit[]>();
          for (const e of cells) byRow.set(e.rowId, [...(byRow.get(e.rowId) ?? []), e]);
          return { ...l, rows: l.rows.map((r) => (byRow.has(r.id) ? applyListCells(r, byRow.get(r.id)!, l.columns) : r)) };
        });
        for (let i = 0; i < cells.length; i += CELLS_CHUNK) {
          const chunk = cells.slice(i, i + CELLS_CHUNK);
          send(() => utils.client.lists.setCells.mutate({ id, cells: chunk }));
        }
      },
      removeRows(rowIds: string[]) {
        if (!rowIds.length) return;
        const ids = new Set(rowIds);
        patch((l) => ({ ...l, rows: l.rows.filter((r) => !ids.has(r.id)) }));
        send(() => utils.client.lists.removeRows.mutate({ id, rowIds }));
      },
    };
  }, [utils, id]);

  return { ...ops, saving: pending > 0 };
}

/** Значение ячейки для буфера обмена и выгрузки: флаг — «да» / пусто. */
export const cellText = (type: string, value: string | undefined) => (type === 'flag' ? (value ? t('да') : '') : value ?? '');

/** Строки таблицы для буфера обмена (TSV, как у Excel): ячейки с табуляцией, переводом строки или кавычкой — в кавычках. */
export function toClipboardTable(lines: string[][]): string {
  const cell = (v: string) => (/["\t\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return lines.map((line) => line.map(cell).join('\t')).join('\n');
}

/** Отказ: строк стало бы больше предела. */
export const rowsLimitText = (): string => t('В списке не может быть больше {n} строк', { n: LIST_MAX_ROWS.toLocaleString(locale()) });
