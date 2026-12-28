import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { CheckCircle2, Gauge } from 'lucide-react';
import { pindexActive, pindexListPlan, type PindexListJobView } from '@ft/shared';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { Button, Card, Empty, Field, Spinner, WarnNote } from '../../components/ui.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';
import { errorText } from '../../lib/errors.ts';
import { locale, t, tx } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';
import { columnTitle, type ListData } from './lists.ts';
import { useRowQueue } from './rowQueue.ts';
import { pindexSources, pindexTargets, pindexUnavailable, usePindexListState } from './usePindexList.ts';

// Расчёт PIndex по всем строкам списка с Telegram ID. Идёт на сервере и у воркера: страницу можно закрыть.

const num = (n: number) => n.toLocaleString(locale());

export function PindexOperation({ list }: { list: ListData }) {
  const utils = trpc.useUtils();
  const queue = useRowQueue(list.id);
  const state = usePindexListState(true, 15_000);
  const [pickedFrom, setFrom] = useState('');
  const [pickedTo, setTo] = useState('');
  const [recalc, setRecalc] = useState(false);
  const [starting, setStarting] = useState(false);
  const settle = { onError: (e: unknown) => toast(errorText(e), 'error'), onSettled: () => void utils.pindex.currentList.invalidate() };
  const cancel = trpc.pindex.cancelList.useMutation(settle);
  const dismiss = trpc.pindex.dismissList.useMutation(settle);

  const sources = pindexSources(list);
  const targets = pindexTargets(list);
  // Колонку могли удалить из структуры, пока настраивали.
  const from = sources.find((c) => c.id === pickedFrom) ?? sources[0];
  const to = targets.find((c) => c.id === pickedTo) ?? targets[0];
  const plan = useMemo(
    () => (from && to ? pindexListPlan(list.rows, { tgColumnId: from.id, columnId: to.id, recalc }) : null),
    [list.rows, from?.id, to?.id, recalc],
  );
  const why = pindexUnavailable(list, state.data);
  const job = state.data?.job ?? null;
  const active = pindexActive(job);

  const start = async () => {
    if (!from || !to) return;
    setStarting(true);
    try {
      // Правки строк, ещё стоящие в очереди, уходят раньше: план расчёта сервер составляет по своему списку.
      await queue.run(async () => {});
      const started = await utils.client.pindex.startList.mutate({ listId: list.id, tgColumnId: from.id, columnId: to.id, recalc });
      utils.pindex.currentList.setData(undefined, { available: true, job: started });
    } catch (e) {
      toast(errorText(e), 'error');
      void utils.pindex.currentList.invalidate();
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-5">
      <p className="text-sm text-dim">
        {t('Для каждого Telegram ID списка берутся комментарии пользователя, воркер оценивает их, и сумма оценок пишется в колонку PIndex. Если комментариев нет или посчитать не удалось, ячейка остаётся как была. Расчёт идёт без участия страницы — её можно закрыть.')}
      </p>

      {job && (active || job.listId === list.id) && (
        <JobCard
          job={job}
          here={job.listId === list.id}
          busy={cancel.isPending || dismiss.isPending}
          cancelling={cancel.variables?.id === job.id && (cancel.isPending || cancel.data === true)}
          onCancel={() => cancel.mutate({ id: job.id })}
          onDismiss={() => dismiss.mutate({ id: job.id })}
        />
      )}

      {from && to ? (
        <>
          <div className="flex flex-wrap gap-x-5 gap-y-4">
            <Field group label={t('Колонка с Telegram ID')}>
              <GlyphSelect value={from.id} onChange={setFrom} disabled={active} className="w-80 max-w-full" items={sources.map((c) => ({ value: c.id, label: columnTitle(c), icon: attrGlyph(c.type) }))} />
            </Field>
            <Field group label={t('Куда записать PIndex')}>
              <GlyphSelect value={to.id} onChange={setTo} disabled={active} className="w-80 max-w-full" items={targets.map((c) => ({ value: c.id, label: columnTitle(c), icon: attrGlyph(c.type) }))} />
            </Field>
          </div>

          <label className="flex w-fit cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={recalc} disabled={active} onChange={(e) => setRecalc(e.target.checked)} className="accent-[var(--color-mint)]" />
            {t('Пересчитать уже сохраненные значения')}
          </label>

          {why && !active && <WarnNote>{t('Расчёт недоступен: {why}', { why })}</WarnNote>}

          <div className="flex flex-wrap items-center gap-4">
            <Button variant="primary" disabled={!!why || !state.data || active || starting || !plan?.items.length} onClick={() => void start()}>
              <Gauge size={16} /> {starting ? t('Запускается…') : t('Рассчитать PIndex')}
            </Button>
            {plan && !active && (
              <span className="font-mono text-xs text-dim">
                {[
                  plan.items.length ? t('будет рассчитано ID: {ids} · строк: {rows}', { ids: num(plan.items.length), rows: num(plan.rows) }) : t('Считать нечего'),
                  plan.filled ? t('уже с PIndex: {n}', { n: num(plan.filled) }) : '',
                  plan.noId ? t('без числового ID: {n}', { n: num(plan.noId) }) : '',
                ].filter(Boolean).join(' · ')}
              </span>
            )}
          </div>
        </>
      ) : <Empty>{t('Расчёт недоступен: {why}', { why: why ?? '' })}</Empty>}
    </div>
  );
}

function JobCard({ job, here, busy, cancelling, onCancel, onDismiss }: {
  job: PindexListJobView;
  /** Расчёт — по этому списку. */
  here: boolean;
  busy: boolean;
  cancelling: boolean;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const active = pindexActive(job);
  const title = job.state === 'queued' ? t('Расчёт PIndex ждёт воркера')
    : active ? t('Идёт расчёт PIndex')
    : job.state === 'done' ? t('Расчёт PIndex завершён')
    : job.state === 'cancelled' ? t('Расчёт PIndex остановлен')
    : t('Расчёт PIndex прерван');
  const part = job.current?.total ? job.current.done / job.current.total : 0;
  const percent = job.total ? Math.min(100, (100 * (job.done + part)) / job.total) : 0;
  const stats = [
    t('Обработано ID: {done} из {total}', { done: num(job.done), total: num(job.total) }),
    t('заполнено строк: {n}', { n: num(job.written) }),
    job.empty ? t('без комментариев: {n}', { n: num(job.empty) }) : '',
    job.errors ? t('с ошибкой: {n}', { n: num(job.errors) }) : '',
    job.skipped ? t('строки изменились: {n}', { n: num(job.skipped) }) : '',
    job.truncated ? t('комментарии получены не все: {n}', { n: num(job.truncated) }) : '',
  ].filter(Boolean).join(' · ');
  return (
    <Card
      editing={job.state === 'failed'}
      title={<>{active ? <Spinner className="size-3" /> : job.state === 'done' ? <CheckCircle2 size={13} /> : <Gauge size={13} />} {title}</>}
      actions={active ? (
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy || cancelling}>{cancelling ? t('отменяется…') : t('Отмена')}</Button>
      ) : (
        <Button size="sm" variant="ghost" onClick={onDismiss} disabled={busy}>{t('Скрыть')}</Button>
      )}
    >
      {!here && (
        <p className="mb-2 text-sm">
          {t('Расчёт идёт по другому списку:')}{' '}
          <Link to="/lists/$id" params={{ id: job.listId }} search={{ tab: 'operations' }} className="font-semibold hover:text-mint">{job.listTitle}</Link>
        </p>
      )}
      {active && (
        <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} className="mb-2 h-1.5 overflow-hidden rounded-full bg-line">
          <div className="h-full bg-mint transition-[width]" style={{ width: `${percent}%` }} />
        </div>
      )}
      <div className="font-mono text-xs text-dim">{stats}</div>
      {job.state === 'running' && (
        <div className="mt-1 font-mono text-xs text-mute">
          {[
            job.current ? t('комментарии текущего пользователя: {done} из {total}', { done: num(job.current.done), total: num(job.current.total) }) : t('запрос комментариев…'),
            job.worker ? t('исполняет воркер «{name}»', { name: job.worker }) : '',
          ].filter(Boolean).join(' · ')}
        </div>
      )}
      {job.error ? <div className="mt-2 text-xs text-danger">{tx(job.error)}</div>
        : job.lastError && <div className="mt-2 text-xs text-warn">{t('Последняя ошибка: {error}', { error: tx(job.lastError) })}</div>}
      {!active && (job.errors > 0 || job.done < job.total) && (
        <div className="mt-2 text-xs text-dim">{t('Чтобы досчитать остальные строки, запустите расчёт ещё раз без пересчёта сохранённых значений.')}</div>
      )}
    </Card>
  );
}
