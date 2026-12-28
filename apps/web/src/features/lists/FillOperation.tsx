import { useMemo, useState, type ComponentProps } from 'react';
import clsx from 'clsx';
import { PaintBucket, X } from 'lucide-react';
import { LIST_FILL_COLORS, fillListEdits, listFillSpecial, listFillable, pindexCellId, type ListFillJobView } from '@ft/shared';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { Button, Empty, Field, Select, WarnNote } from '../../components/ui.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';
import { locale, t } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { errorText } from '../../lib/errors.ts';
import { trpc } from '../../lib/trpc.ts';
import { ListJobCard } from './ListJobCard.tsx';
import { useRowQueue } from './rowQueue.ts';
import { listFillActive, useListFillState } from './useListFill.ts';
import { columnTitle, useListOps, type ListData } from './lists.ts';

// Заливка цветом по условию: ячейки одной колонки у строк, прошедших условие, получают цвет (или теряют его).

type Condition = 'checked' | 'unchecked' | 'special';

const num = (n: number) => n.toLocaleString(locale());

export function FillOperation({ list, checked }: { list: ListData; checked: ReadonlySet<string> }) {
  const ops = useListOps(list.id);
  const [pickedColumn, setColumn] = useState('');
  /** '' — снять заливку. */
  const [color, setColor] = useState<string>('#ffff00');
  const [pickedCondition, setCondition] = useState<Condition>('checked');
  const [pickedSpecial, setSpecial] = useState('');
  const [starting, setStarting] = useState(false);
  // Особое условие проверяет сервер — длительным заданием.
  const utils = trpc.useUtils();
  const queue = useRowQueue(list.id);
  const state = useListFillState(true);
  const settle = { onError: (e: unknown) => toast(errorText(e), 'error'), onSettled: () => void utils.listFill.current.invalidate() };
  const cancel = trpc.listFill.cancel.useMutation(settle);
  const dismiss = trpc.listFill.dismiss.useMutation(settle);
  const job = state.data?.job ?? null;
  const active = listFillActive(job);

  const columns = list.columns.filter((c) => listFillable(c.type));
  // Колонку могли удалить из структуры, пока настраивали.
  const column = columns.find((c) => c.id === pickedColumn) ?? columns[0];
  const specials = column ? listFillSpecial(column.type) : [];
  const condition = pickedCondition === 'special' && !specials.length ? 'checked' : pickedCondition;
  const special = specials.find((s) => s.id === pickedSpecial) ?? specials[0];

  const rows = useMemo(
    () => (condition === 'special' ? [] : list.rows.filter((r) => checked.has(r.id) === (condition === 'checked'))),
    [list.rows, checked, condition],
  );
  const columnId = column?.id;
  const edits = useMemo(() => (columnId ? fillListEdits(rows, columnId, color) : []), [rows, columnId, color]);

  const ids = useMemo(
    () => (condition === 'special' && columnId ? new Set(list.rows.map((r) => pindexCellId(r, columnId)).filter(Boolean)).size : 0),
    [list.rows, columnId, condition],
  );

  if (!column) return <Empty>{t('В списке нет колонок, которые можно залить: у цветовой метки и PIndex цвет следует из значения')}</Empty>;

  const onStart = async () => {
    setStarting(true);
    try {
      // Правки строк, ещё стоящие в очереди, уходят раньше: проверяется список на сервере.
      await queue.run(async () => {});
      const started = await utils.client.listFill.start.mutate({ listId: list.id, columnId: column.id, color, special: 'funstat-comments' });
      utils.listFill.current.setData(undefined, { available: true, job: started });
    } catch (e) {
      toast(errorText(e), 'error');
      void utils.listFill.current.invalidate();
    } finally {
      setStarting(false);
    }
  };
  const onRun = () => {
    ops.setCells(edits);
    toast(color ? t('Залито ячеек: {n}', { n: num(edits.length) }) : t('Заливка снята с ячеек: {n}', { n: num(edits.length) }));
  };

  return (
    <div className="max-w-4xl space-y-5">
      <p className="text-sm text-dim">
        {t('Ячейки выбранной колонки заливаются цветом в строках, для которых выполнено условие. Прежний цвет этих ячеек заменяется, остальные строки не меняются.')}
      </p>

      {job && (active || job.listId === list.id) && (
        <FillJobCard
          job={job}
          here={job.listId === list.id}
          busy={cancel.isPending || dismiss.isPending}
          cancelling={cancel.variables?.id === job.id && (cancel.isPending || cancel.data === true)}
          onCancel={() => cancel.mutate({ id: job.id })}
          onDismiss={() => dismiss.mutate({ id: job.id })}
        />
      )}

      <Field group label={t('Колонка')}>
        <GlyphSelect value={column.id} onChange={setColumn} className="w-80 max-w-full" items={columns.map((c) => ({ value: c.id, label: columnTitle(c), icon: attrGlyph(c.type) }))} />
      </Field>

      <Field group label={t('Цвет')}>
        <ColorPicker value={color} onChange={setColor} />
      </Field>

      <Field group label={t('Условие')}>
        <div className="space-y-2">
          <Select aria-label={t('Условие')} value={condition} onChange={(e) => setCondition(e.target.value as Condition)} className="w-[28rem]! max-w-full">
            <option value="checked">{t('Выбранные')}</option>
            <option value="unchecked">{t('Не выбранные')}</option>
            <option value="special" disabled={!specials.length}>{specials.length ? t('Особое, по типу колонки') : t('Особое, по типу колонки (для этой колонки нет)')}</option>
          </Select>
          {condition === 'special' && special && (
            <Select aria-label={t('Особое, по типу колонки')} value={special.id} onChange={(e) => setSpecial(e.target.value)} className="w-[28rem]! max-w-full">
              {specials.map((s) => <option key={s.id} value={s.id}>{t(s.label)}</option>)}
            </Select>
          )}
        </div>
      </Field>

      {condition === 'special' && (
        <div className="space-y-2 text-sm text-dim">
          <p>{t('Число комментариев пользователя в нашей базе сравнивается с числом его сообщений в FunStat. Большая разница, в любую сторону: у нас до 10 — больше 5, до 100 — больше 20, до 1000 — больше 50, выше 1000 — больше 100.')}</p>
          <p>{t('Если шлюз или FunStat не ответил, проверка останавливается с сообщением; залитое до этого остаётся. Пользователи, закрывшие свои данные в FunStat, пропускаются. Она идёт без участия страницы — её можно закрыть.')}</p>
        </div>
      )}
      {condition === 'special' && state.data && !state.data.available && !active && <WarnNote>{t('Нет ни одного токена FunStat, годного для запроса')}</WarnNote>}
      {condition !== 'special' && !checked.size && (
        <p className="text-xs text-mute">{t('Ни одна строка не выбрана. Выбор — чекбоксы в первой колонке на вкладке «Данные».')}</p>
      )}

      <div className="flex flex-wrap items-center gap-4">
        <Button
          variant="primary"
          disabled={condition === 'special' ? !ids || active || starting || !state.data?.available : !edits.length || ops.saving}
          onClick={() => (condition === 'special' ? void onStart() : onRun())}
        >
          <PaintBucket size={16} /> {starting ? t('Запускается…') : ops.saving ? t('Выполняется…') : color ? t('Залить') : t('Снять заливку')}
        </Button>
        {condition === 'special' ? !active && (
          <span className="font-mono text-xs text-dim">{t('будет проверено ID: {n}', { n: num(ids) })}</span>
        ) : (
          <span className="font-mono text-xs text-dim">
            {t('подходит строк: {rows} · изменится ячеек: {cells}', { rows: num(rows.length), cells: num(edits.length) })}
          </span>
        )}
      </div>
    </div>
  );
}

function FillJobCard({ job, ...card }: Omit<ComponentProps<typeof ListJobCard>, 'job' | 'title' | 'icon' | 'percent' | 'stats' | 'children'> & { job: ListFillJobView }) {
  const title = job.state === 'queued' ? t('Заливка по условию ждёт в очереди')
    : job.state === 'running' ? t('Идёт сравнение с FunStat')
    : job.state === 'done' ? t('Заливка по условию завершена')
    : t('Заливка по условию остановлена');
  const stats = [
    t('Проверено ID: {done} из {total}', { done: num(job.done), total: num(job.total) }),
    t('с большой разницей: {n}', { n: num(job.matched) }),
    t('изменён цвет ячеек: {n}', { n: num(job.filled) }),
    job.hidden ? t('пропущено, данные скрыты в FunStat: {n}', { n: num(job.hidden) }) : '',
  ].filter(Boolean).join(' · ');
  return <ListJobCard {...card} job={job} title={title} icon={PaintBucket} percent={job.total ? (100 * job.done) / job.total : 0} stats={stats} />;
}

const swatch = 'size-7 cursor-pointer rounded-md border border-text/25 transition hover:scale-110';
const chosen = 'ring-2 ring-mint ring-offset-2 ring-offset-bg';

/** Палитра, как в меню ячейки (FillPalette.tsx): готовые цвета, свой и «Без заливки». */
function ColorPicker({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  const own = value && !(LIST_FILL_COLORS as readonly string[]).includes(value) ? value : undefined;
  return (
    <div className="grid w-fit grid-cols-7 gap-2">
      {LIST_FILL_COLORS.map((c) => (
        <button key={c} type="button" aria-label={c} title={c} aria-pressed={value === c} onClick={() => onChange(c)} className={clsx(swatch, value === c && chosen)} style={{ background: c }} />
      ))}
      <label title={t('Свой цвет')} className={clsx('relative size-7 cursor-pointer rounded-md border border-dashed border-text/40', own && chosen)} style={own ? { background: own } : undefined}>
        <input type="color" aria-label={t('Свой цвет')} value={own ?? '#2ee0ac'} onChange={(e) => onChange(e.target.value)} className="absolute inset-0 size-full cursor-pointer opacity-0" />
      </label>
      <button type="button" aria-label={t('Без заливки')} title={t('Без заливки')} aria-pressed={!value} onClick={() => onChange('')} className={clsx(swatch, 'grid place-items-center text-dim', !value && chosen)}>
        <X size={13} />
      </button>
    </div>
  );
}
