import { useDeferredValue, useMemo, useState, type ReactNode } from 'react';
import { CopyMinus } from 'lucide-react';
import { LIST_MAX_CELL, LIST_TEXTLIST, dedupeListRows, listDedupeColumns, listJoinable, listSearchColumns, type ListDedupe, type ListColumn } from '@ft/shared';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { Button, Dialog, Empty, Field, Input, Select, WarnNote } from '../../components/ui.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';
import { errorText } from '../../lib/errors.ts';
import { locale, t, tn } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';
import { useRowQueue } from './rowQueue.ts';
import { columnTitle, type ListData } from './lists.ts';

// Дедупликация: значения выбранной колонки становятся уникальными — строки с одним значением сливаются в первую из них.
// Что получится, считает здесь та же функция, которой операцию выполняет сервер (dedupeListRows в @ft/shared).

/** Разделители на выбор; «другой…» — свой, до 10 знаков. */
const SEPARATORS = [
  { value: '; ', label: 'точка с запятой ;' },
  { value: ', ', label: 'запятая ,' },
  { value: ' | ', label: 'вертикальная черта |' },
  { value: ' / ', label: 'косая черта /' },
  { value: ' ', label: 'пробел' },
  { value: '\n', label: 'перевод строки' },
] as const;

/** Настройка колонки; own — разделитель вписан вручную. */
interface Merge { do: 'first' | 'join'; sep: string; own: boolean }
const FIRST: Merge = { do: 'first', sep: SEPARATORS[0].value, own: false };

export function DedupeOperation({ list }: { list: ListData }) {
  const queue = useRowQueue(list.id);
  const utils = trpc.useUtils();
  const candidates = listDedupeColumns(list.columns);
  const [picked, setPicked] = useState<string | null>(null);
  const [merges, setMerges] = useState<Record<string, Merge>>({});
  const [asking, setAsking] = useState(false);
  const [running, setRunning] = useState(false);
  const dedupe = trpc.lists.dedupe.useMutation();

  const main = candidates.find((c) => c.id === picked) ?? candidates[0];
  const mainId = main?.id ?? '';
  const others = list.columns.filter((c) => c.id !== mainId);
  const mergeOf = (c: ListColumn): Merge => (listJoinable(c.type) ? merges[c.id] ?? FIRST : FIRST);
  const joinable = others.filter((c) => listJoinable(c.type));

  const op = useMemo<ListDedupe>(() => ({
    columnId: mainId,
    others: Object.fromEntries(list.columns.filter((c) => c.id !== mainId).map((c) => {
      const m = listJoinable(c.type) ? merges[c.id] ?? FIRST : FIRST;
      return [c.id, m.do === 'join' ? { do: 'join' as const, sep: c.type === LIST_TEXTLIST ? '; ' : m.sep } : { do: 'first' as const }];
    })),
  }), [list.columns, mainId, merges]);
  // Список бывает в сто тысяч строк: набор своего разделителя не ждёт пересчёта.
  const shown = useDeferredValue(op);
  const result = useMemo(() => dedupeListRows(list.rows, list.columns, shown), [list.rows, list.columns, shown]);

  if (!main) return <Empty>{t('В списке нет колонок со значениями, которые можно сравнить')}</Empty>;

  const noSep = joinable.some((c) => c.type !== LIST_TEXTLIST && mergeOf(c).do === 'join' && !mergeOf(c).sep);
  const removed = result.removed.length;
  /** Колонки-атрибуты, где после соединения в ячейке окажется несколько значений: поиск списком их не разберёт. */
  const unsearchable = listSearchColumns(joinable).filter((c) => mergeOf(c).do === 'join');

  /** Общая настройка всех колонок; null — у колонок она разная. */
  const all = joinable.map(mergeOf);
  const common = all.length && all.every((m) => m.do === all[0]!.do && m.sep === all[0]!.sep && m.own === all[0]!.own) ? all[0]! : null;

  const run = async () => {
    setAsking(false);
    setRunning(true);
    try {
      // После ещё не отправленных правок строк; список затем перечитывается целиком.
      const r = await queue.run(() => dedupe.mutateAsync({ id: list.id, version: list.version, op }));
      toast(r.removed ? tn(r.removed, 'Удалена {n} строка с повторами|Удалены {n} строки с повторами|Удалено {n} строк с повторами') : t('Повторов нет'));
      void utils.lists.list.invalidate();
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      queue.reload();
      setRunning(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-5">
      <p className="text-sm text-dim">
        {t('Строки с одинаковым значением выбранной колонки сливаются в одну — первую из них. Телефоны, даты и номера документов сравниваются независимо от записи, текст — без учёта регистра и лишних пробелов. Строки, где значения нет, остаются как есть.')}
      </p>

      <Field group label={t('Колонка с уникальными значениями')}>
        <GlyphSelect
          value={mainId}
          onChange={setPicked}
          className="w-80 max-w-full"
          items={candidates.map((c) => ({ value: c.id, label: columnTitle(c), icon: attrGlyph(c.type) }))}
        />
      </Field>

      {others.length > 0 && (
        <Field group label={t('Что делать с остальными колонками')} hint={t('Первое значение — первое непустое среди сливаемых строк. При соединении повторяющиеся значения записываются один раз.')}>
          <div className="rounded-2xl border border-line bg-panel">
            {joinable.length > 1 && (
              <MergeRow
                title={<span className="text-sm text-dim">{t('Для всех колонок')}</span>}
                name={t('Для всех колонок')}
                merge={common}
                onChange={(m) => setMerges(Object.fromEntries(joinable.map((c) => [c.id, m])))}
              />
            )}
            {others.map((c) => (
              <MergeRow
                key={c.id}
                title={(
                  <span className="flex min-w-0 items-center gap-2 text-sm font-semibold">
                    <AttrGlyph field={c.type} size={14} className="shrink-0 text-mint/70" />
                    <span className="truncate">{columnTitle(c)}</span>
                  </span>
                )}
                name={columnTitle(c)}
                type={c.type}
                merge={mergeOf(c)}
                onChange={(m) => setMerges({ ...merges, [c.id]: m })}
              />
            ))}
          </div>
        </Field>
      )}

      {unsearchable.length > 0 && removed > 0 && (
        <WarnNote>{t('«Поиск списком» не разбирает несколько значений в одной ячейке: {names}', { names: unsearchable.map((c) => `«${columnTitle(c)}»`).join(', ') })}</WarnNote>
      )}
      {result.cut > 0 && (
        <WarnNote>{tn(result.cut, 'В {n} ячейке соединённые значения не поместятся в {max} знаков — лишние будут отброшены|В {n} ячейках соединённые значения не поместятся в {max} знаков — лишние будут отброшены|В {n} ячейках соединённые значения не поместятся в {max} знаков — лишние будут отброшены', { max: LIST_MAX_CELL })}</WarnNote>
      )}

      <div className="flex flex-wrap items-center gap-4">
        <Button variant="primary" disabled={!removed || noSep || running || shown !== op} onClick={() => setAsking(true)}>
          <CopyMinus size={16} /> {running ? t('Выполняется…') : t('Убрать повторы')}
        </Button>
        <span className="font-mono text-xs text-dim">
          {noSep ? t('Укажите разделитель')
            : !removed ? t('Повторов нет')
            : t('повторяющихся значений: {groups} · будет удалено строк: {removed} · останется: {left}', {
              groups: result.groups.toLocaleString(locale()), removed: removed.toLocaleString(locale()), left: result.rows.length.toLocaleString(locale()),
            })}
        </span>
      </div>

      <Dialog open={asking} onOpenChange={setAsking} title={t('Дедупликация')}>
        <div className="space-y-5">
          <p className="text-sm">
            {tn(removed, 'Будет удалена {n} строка с повторами в колонке «{column}». Отменить это нельзя.|Будут удалены {n} строки с повторами в колонке «{column}». Отменить это нельзя.|Будет удалено {n} строк с повторами в колонке «{column}». Отменить это нельзя.', { column: columnTitle(main) })}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setAsking(false)}>{t('Отмена')}</Button>
            <Button variant="danger" disabled={!removed} onClick={() => void run()}>{t('Убрать повторы')}</Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

/** Действие с одной колонкой (или со всеми сразу; merge = null — у колонок оно разное). */
function MergeRow({ title, name, type, merge, onChange }: {
  title: ReactNode;
  name: string;
  type?: string;
  merge: Merge | null;
  onChange: (m: Merge) => void;
}) {
  const m = merge ?? FIRST;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line-soft px-3 py-2 last:border-0">
      <div className="min-w-24 flex-1">{title}</div>
      <Select
        aria-label={`${name}: ${t('Действие')}`}
        value={merge ? merge.do : ''}
        disabled={type !== undefined && !listJoinable(type)}
        onChange={(e) => onChange({ ...m, do: e.target.value as Merge['do'] })}
        className="h-9! w-72 disabled:opacity-50"
      >
        {!merge && <option value="" disabled>{t('по-разному')}</option>}
        <option value="first">{t('Взять первое значение')}</option>
        <option value="join">{t('Соединить через разделитель')}</option>
      </Select>
      {merge?.do !== 'join' ? <span className="hidden w-72 xl:block" />
        : type === LIST_TEXTLIST ? <span className="w-full text-xs text-mute xl:w-72">{t('каждое значение — элемент списка')}</span>
        : (
          <span className="flex w-full items-center gap-2 xl:w-72">
            <Select
              aria-label={`${name}: ${t('Разделитель')}`}
              value={merge.own ? 'own' : merge.sep}
              onChange={(e) => onChange(e.target.value === 'own' ? { ...merge, own: true, sep: '' } : { ...merge, own: false, sep: e.target.value })}
              className="h-9! min-w-0 flex-1"
            >
              {SEPARATORS.map((s) => <option key={s.value} value={s.value}>{t(s.label)}</option>)}
              <option value="own">{t('другой…')}</option>
            </Select>
            {merge.own && (
              <Input
                autoFocus
                value={merge.sep}
                maxLength={10}
                aria-label={`${name}: ${t('Символ-разделитель')}`}
                title={t('Символ-разделитель')}
                onChange={(e) => onChange({ ...merge, sep: e.target.value })}
                className="h-9! w-20! text-center font-mono"
              />
            )}
          </span>
        )}
    </div>
  );
}
