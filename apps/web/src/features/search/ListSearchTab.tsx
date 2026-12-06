import { useEffect, useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import clsx from 'clsx';
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, CheckCircle2, Columns3, ExternalLink, Filter, ListFilter, ListOrdered, OctagonX, Plus, Search as SearchIcon, SearchCheck, Table2, X } from 'lucide-react';
import {
  LEAK_FIELDS, LIST_SEARCH_KINDS, LIST_TEXTLIST, SEARCH_KINDS, TAG_COLORS, listChecksProblem, listConditionColumns, listResultColumns, listSearchColumns,
  listSearchVariants,
  type DataListSummary, type LeakField, type ListColumn, type ListRowFilter, type ListSearchJobView, type ListSearchVariant, type ListTargetMode,
} from '@ft/shared';
import { ColorMark } from '../../components/ColorMark.tsx';
import { ProgressDialog } from '../../components/ProgressDialog.tsx';
import { VisibilityTag } from '../../components/Sharing.tsx';
import { Button, Card, Empty, Input, Select, Spinner, Tag } from '../../components/ui.tsx';
import { trpc } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { toast } from '../../lib/toast.ts';
import { t, tn, tx } from '../../lib/i18n.ts';
import { ColumnChips } from '../lists/ColumnChips.tsx';
import { columnTitle, columnTypeLabel } from '../lists/lists.ts';
import { effectiveMapping, listChecks, type ListCheckDraft, type ListSetup } from './listSearch.ts';
import { chip } from './chip.ts';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';

// Вкладка «Поиск списком» поиска по атрибутам: значения для поиска берутся из одного списка раздела «Списки»,
// найденное сворачивается в строки и пишется в другой. Здесь — выбор и проверка обоих списков, настройки и запуск;
// сам поиск идёт заданием на сервере (listSearch.*), страница показывает его ход и итог.

export function ListSearchTab({ setup, onSetup, canSearch }: {
  setup: ListSetup;
  onSetup: (next: ListSetup) => void;
  /** Доступ активен: без него поиск не запускается. */
  canSearch: boolean;
}) {
  const utils = trpc.useUtils();
  const lists = trpc.lists.list.useQuery({ scope: 'all' });
  const current = trpc.listSearch.current.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.state === 'running' ? 2000 : false),
    refetchIntervalInBackground: true,
  });
  const job = current.data ?? null;
  const running = job?.state === 'running';
  // Окно хода поиска свёрнуто: поиск идёт дальше, его состояние — в боксе над настройками.
  const [hidden, setHidden] = useState(false);
  const start = trpc.listSearch.start.useMutation({
    onSuccess: (j) => {
      utils.listSearch.current.setData(undefined, j);
      setHidden(false);
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const cancel = trpc.listSearch.cancel.useMutation({ onSettled: () => void utils.listSearch.current.invalidate() });
  const dismiss = trpc.listSearch.dismiss.useMutation({ onSettled: () => void utils.listSearch.current.invalidate() });
  // Поиск закончился — число строк в списках и сам список результатов в кэше устарели.
  const jobState = job?.state;
  useEffect(() => {
    if (jobState && jobState !== 'running') void utils.lists.invalidate();
  }, [jobState, utils]);

  const all = lists.data ?? [];
  // В список результатов пишет сам поиск — годятся только списки, которые можно править.
  const writable = all.filter((l) => l.role !== 'viewer');
  const source = all.find((l) => l.id === setup.sourceId) ?? null;
  const target = writable.find((l) => l.id === setup.targetId) ?? null;
  const patch = (p: Partial<ListSetup>) => onSetup({ ...setup, ...p });

  if (lists.isLoading) return <Empty><Spinner /></Empty>;
  if (lists.error) return <Card><div className="text-danger">{errorText(lists.error)}</div></Card>;
  if (!all.length) {
    return (
      <Empty>
        {t('Списков пока нет.')}
        <br />
        <Link to="/lists" className="text-mint hover:underline">{t('Создайте список в разделе «Списки»')}</Link>
      </Empty>
    );
  }

  const searchColumns = source ? listSearchColumns(source.columns) : [];
  const allVariants = source ? listSearchVariants(source.columns) : [];
  const variants = setup.variants ?? new Set(allVariants.filter((v) => v.defaultOn).map((v) => v.id));
  const sameList = !!source && !!target && source.id === target.id;
  const targetColumns = setup.targetColumns ?? new Set(target?.columns.map((c) => c.id));
  const mapping = target ? effectiveMapping(target.columns, setup.mapping) : {};
  const resultColumns = target ? listResultColumns(target.columns, targetColumns, mapping) : [];
  // Отмеченные текстовые списки без атрибута — их надо настроить; прочие незаполняемые колонки просто останутся пустыми.
  const chosenColumns = target?.columns.filter((c) => targetColumns.has(c.id)) ?? [];
  const unmapped = chosenColumns.filter((c) => c.type === LIST_TEXTLIST && !mapping[c.id]);
  const unfilled = chosenColumns.filter((c) => c.type !== LIST_TEXTLIST && !resultColumns.some((r) => r.id === c.id));

  // Колонки, которые поиск заполняет, — только по ним и имеют смысл условия «пуста / заполнена».
  const filledColumns = target?.columns.filter((c) => resultColumns.some((r) => r.id === c.id)) ?? [];
  const checks = listChecks(setup.checks);
  const checksProblem = checks ? listChecksProblem(checks, resultColumns) : null;

  // Что мешает запустить поиск — первая причина показывается рядом с кнопкой.
  const problems = [
    !canSearch && t('Доступ неактивен — поиск недоступен.'),
    running && t('Поиск списком уже идёт — дождитесь его или отмените.'),
    !source && t('Выберите исходный список.'),
    source && !source.rowCount && t('Исходный список пуст — искать нечего.'),
    source && !!source.rowCount && !variants.size && t('Отметьте хотя бы один вариант поиска.'),
    source && setup.filter.start !== null && setup.filter.start > source.rowCount && t('Начальная строка больше числа строк в списке ({n}).', { n: source.rowCount }),
    !target && t('Выберите список результатов.'),
    sameList && t('Исходный список и список результатов не могут быть одним и тем же списком.'),
    target && !sameList && !chosenColumns.length && t('Отметьте хотя бы одну колонку.'),
    target && !sameList && unmapped.length > 0 && t('Назначьте атрибут текстовым спискам: {names}.', { names: unmapped.map((c) => `«${columnTitle(c)}»`).join(', ') }),
    target && !sameList && chosenColumns.length > 0 && !unmapped.length && !resultColumns.length && t('Среди отмеченных колонок нет ни одной, которую заполняет поиск.'),
    target && !sameList && target.rowCount > 0 && !setup.targetMode && t('Выберите, что делать с имеющимися строками.'),
    !checks && t('Заполните условия фильтра строк результата: возраст или колонку.'),
    target && !sameList && checksProblem === 'age' && t('Условию по возрасту нужна отмеченная колонка «Дата рождения» в списке результатов.'),
    target && !sameList && checksProblem === 'column' && t('Условие фильтра ссылается на колонку, которую поиск не заполняет.'),
  ].filter((x): x is string => !!x);

  const run = () => {
    if (!source || !target || !checks || problems.length) return;
    start.mutate({
      sourceId: source.id,
      targetId: target.id,
      variants: [...variants],
      filter: setup.filter,
      targetMode: target.rowCount > 0 ? setup.targetMode : null,
      columns: [...targetColumns],
      mapping,
      checks,
    });
  };

  return (
    <div className="space-y-6">
      {job && (hidden || !running) && (
        <JobCard
          job={job}
          onShow={() => setHidden(false)}
          onCancel={() => cancel.mutate({ id: job.id })}
          onDismiss={() => dismiss.mutate({ id: job.id })}
          busy={cancel.isPending || dismiss.isPending}
        />
      )}

      <ListPicker
        title={t('Исходный список')}
        icon={<ArrowUpFromLine size={13} />}
        hint={t('Значения, по которым будет идти поиск.')}
        lists={all}
        value={source}
        // Варианты поиска и отбор строк относятся к колонкам исходного списка — у другого всё сначала.
        onChange={(id) => patch({ sourceId: id, variants: null, filter: { start: null, count: null, cond: null } })}
        side={source ? <RowFilterBox columns={source.columns} rowCount={source.rowCount} value={setup.filter} onChange={(filter) => patch({ filter })} /> : null}
      >
        {source && !source.rowCount && <Note tone="danger">{t('Исходный список пуст — искать нечего.')}</Note>}
        {source && !searchColumns.length && (
          <Note tone="danger">
            {t('В исходном списке нет колонок с атрибутами, по которым идёт поиск. Нужна хотя бы одна колонка такого типа: {types}.', {
              types: [...new Set(Object.keys(LIST_SEARCH_KINDS).map(columnTypeLabel))].join(', '),
            })}
          </Note>
        )}
        {source && source.rowCount > 0 && allVariants.length > 0 && (
          <VariantPicker columns={source.columns} variants={allVariants} value={variants} onChange={(v) => patch({ variants: v })} />
        )}
      </ListPicker>

      <ListPicker
        title={t('Список результатов')}
        icon={<ArrowDownToLine size={13} />}
        hint={t('Куда записывать найденное. Только списки, которые вы можете изменять.')}
        lists={writable}
        value={target}
        // Выбор «очистить / дописать», колонки и атрибуты текстовых списков относятся к конкретному списку.
        // Условия фильтра по колонкам — тоже: у другого списка колонки свои; условия по возрасту остаются.
        onChange={(id) => patch({ targetId: id, targetMode: null, targetColumns: null, mapping: {}, checks: setup.checks.filter((c) => c.kind === 'age') })}
        disabledId={source?.id}
      >
        {sameList && <Note tone="danger">{t('Исходный список и список результатов не могут быть одним и тем же списком.')}</Note>}
        {target && !sameList && target.columns.length > 0 && (
          <>
            <ColumnToggle columns={target.columns} value={targetColumns} onChange={(v) => patch({ targetColumns: v })} />
            <TextListMapping
              columns={chosenColumns.filter((c) => c.type === LIST_TEXTLIST)}
              mapping={mapping}
              onChange={(id, field) => patch({ mapping: { ...setup.mapping, [id]: field } })}
            />
            {unfilled.length > 0 && (
              <Note tone="ok">{t('Поиск не заполняет и оставит пустыми: {names}.', { names: unfilled.map((c) => `«${columnTitle(c)}»`).join(', ') })}</Note>
            )}
          </>
        )}
        {target && !sameList && target.rowCount > 0 && (
          <>
            <Note tone="warn">
              {t('В списке результатов уже есть данные: {n} {rows}.', { n: target.rowCount, rows: tn(target.rowCount, 'строка|строки|строк') })}
            </Note>
            <div className="mt-3 space-y-2 text-sm">
              <ModeRadio value="clear" mode={setup.targetMode} onChange={(targetMode) => patch({ targetMode })}>{t('Очистить список результатов')}</ModeRadio>
              <ModeRadio value="append" mode={setup.targetMode} onChange={(targetMode) => patch({ targetMode })}>
                {t('Дописать результаты поиска в конец без проверки уникальности строк')}
              </ModeRadio>
              {!setup.targetMode && <div className="font-mono text-[11px] text-mute">{t('Выберите, что делать с имеющимися строками.')}</div>}
            </div>
          </>
        )}
      </ListPicker>

      <div className="grid items-start gap-x-6 gap-y-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <ResultFilterBox columns={filledColumns} value={setup.checks} onChange={(next) => patch({ checks: next })} />
        <div className="flex flex-col items-end gap-3">
          <Button variant="primary" className="h-12 px-6" onClick={run} disabled={problems.length > 0 || start.isPending}>
            {start.isPending ? <Spinner className="border-mint-ink/30 border-t-mint-ink" /> : <><SearchIcon size={16} /> {t('Искать по списку')}</>}
          </Button>
          <span className={clsx('text-right text-sm', problems.length ? 'text-mute' : 'text-dim')}>
            {problems[0] ?? t('По каждой строке — поиск в шлюзе (около секунды на запрос); найденное сразу пишется в список результатов.')}
          </span>
        </div>
      </div>

      <ProgressDialog
        open={running && !hidden}
        title={t('Поиск списком')}
        value={job && job.total ? job.done / job.total : null}
        status={job ? t('Обработано строк: {done} из {total}', { done: job.done, total: job.total }) : t('Запуск…')}
        detail={job ? jobStats(job) : undefined}
        startedAt={job ? new Date(job.startedAt).getTime() : null}
        onCancel={() => job && cancel.mutate({ id: job.id })}
        cancelling={cancel.isPending}
        onHide={() => setHidden(true)}
      />
    </div>
  );
}

/** «найдено по 12 · записано строк: 15 · пропущено: 1 · ошибок: 2» */
function jobStats(job: ListSearchJobView): string {
  return [
    t('найдено по {n}', { n: job.found }),
    t('записано строк: {n}', { n: job.written }),
    job.rejected ? t('отсеяно фильтром: {n}', { n: job.rejected }) : '',
    job.skipped ? t('пропущено: {n}', { n: job.skipped }) : '',
    job.errors ? t('ошибок: {n}', { n: job.errors }) : '',
  ].filter(Boolean).join(' · ');
}

/** Состояние поиска списком над настройками: идущий со свёрнутым окном или итог последнего. */
function JobCard({ job, onShow, onCancel, onDismiss, busy }: {
  job: ListSearchJobView;
  onShow: () => void;
  onCancel: () => void;
  onDismiss: () => void;
  busy: boolean;
}) {
  const running = job.state === 'running';
  const title = running ? t('Идёт поиск списком')
    : job.state === 'done' ? t('Поиск списком завершён')
    : job.state === 'cancelled' ? t('Поиск списком остановлен')
    : t('Поиск списком прерван');
  return (
    <Card
      className="animate-fade-up"
      editing={job.state === 'failed'}
      title={<>{running ? <Spinner className="size-3" /> : job.state === 'done' ? <CheckCircle2 size={13} /> : <ListOrdered size={13} />} {title}</>}
      actions={running ? (
        <>
          <Button size="sm" onClick={onShow}>{t('Показать')}</Button>
          <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>{t('Отмена')}</Button>
        </>
      ) : (
        <Button size="sm" variant="ghost" onClick={onDismiss} disabled={busy}>{t('Скрыть')}</Button>
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <Link to="/lists/$id" params={{ id: job.sourceId }} className="font-semibold hover:text-mint">{job.sourceTitle}</Link>
        <span className="text-mute">→</span>
        <Link to="/lists/$id" params={{ id: job.targetId }} className="font-semibold hover:text-mint">{job.targetTitle}</Link>
      </div>
      <div className="mt-2 font-mono text-xs text-dim">
        {t('Обработано строк: {done} из {total}', { done: job.done, total: job.total })} · {jobStats(job)}
      </div>
      {job.error && <Note tone="danger">{tx(job.error)}</Note>}
      {!running && job.lastRow !== null && job.done < job.total && (
        <Note tone="warn">
          {t('Последняя обработанная строка исходного списка — {n}. Чтобы продолжить, укажите в отборе строк «С какой строки» {next} и выберите «Дописать».', { n: job.lastRow, next: job.lastRow + 1 })}
        </Note>
      )}
    </Card>
  );
}

/** Вид условия фильтра в выпадающем списке: «вид:сравнение». */
const CHECK_KINDS = [
  { id: 'age:gt', label: 'Возраст больше' },
  { id: 'age:lt', label: 'Возраст меньше' },
  { id: 'column:filled', label: 'Колонка заполнена' },
  { id: 'column:empty', label: 'Колонка пуста' },
] as const;

/**
 * Фильтр строк, добавляемых в список результатов: строка записывается, только если выполнены все условия —
 * возраст больше / меньше стольких лет (по колонке даты рождения), колонка пуста / заполнена. columns — колонки,
 * которые поиск заполняет.
 */
function ResultFilterBox({ columns, value, onChange }: { columns: ListColumn[]; value: ListCheckDraft[]; onChange: (next: ListCheckDraft[]) => void }) {
  const set = (i: number, c: ListCheckDraft) => onChange(value.map((x, j) => (j === i ? c : x)));
  const setKind = (i: number, id: string) => {
    const [kind, op] = id.split(':') as ['age' | 'column', string];
    const was = value[i]!;
    set(i, kind === 'age'
      ? { kind, op: op as 'gt' | 'lt', years: was.kind === 'age' ? was.years : 18 }
      : { kind, op: op as 'empty' | 'filled', columnId: was.kind === 'column' ? was.columnId : columns[0]?.id ?? '' });
  };
  return (
    <div className="rounded-2xl border border-line p-5">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
        <ListFilter size={13} className="text-mint" /> {t('Фильтр строк результата — необязательно')}
      </div>
      <p className="mb-3 text-xs text-mute">
        {value.length
          ? t('В список результатов попадут только строки, для которых выполнены все условия. Строка без даты рождения условие по возрасту не проходит.')
          : t('Условий нет — в список результатов записываются все найденные строки.')}
      </p>
      <div className="space-y-2">
        {value.map((c, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <Select value={`${c.kind}:${c.op}`} onChange={(e) => setKind(i, e.target.value)} className="h-9">
              {CHECK_KINDS.map((k) => <option key={k.id} value={k.id}>{t(k.label)}</option>)}
            </Select>
            {c.kind === 'age' ? (
              <>
                <Input
                  type="number"
                  min={0}
                  max={150}
                  value={c.years ?? ''}
                  onChange={(e) => {
                    const n = Number.parseInt(e.target.value, 10);
                    set(i, { ...c, years: Number.isFinite(n) && n >= 0 && n <= 150 ? n : null });
                  }}
                  className={clsx('h-9 w-24! font-mono', c.years === null && 'border-danger!')}
                />
                <span className="text-sm text-dim">{t('лет')}</span>
              </>
            ) : (
              <GlyphSelect
                value={c.columnId}
                onChange={(columnId) => set(i, { ...c, columnId })}
                className={clsx('h-9 min-w-48', !columns.some((x) => x.id === c.columnId) && 'border-danger!')}
                placeholder={t('— выберите колонку —')}
                items={columns.map((x) => ({ value: x.id, label: columnTitle(x), icon: attrGlyph(x.type) }))}
              />
            )}
            <button type="button" onClick={() => onChange(value.filter((_, j) => j !== i))} title={t('Убрать условие')} className="cursor-pointer text-mute transition hover:text-danger">
              <X size={15} />
            </button>
          </div>
        ))}
      </div>
      <Button size="sm" variant="ghost" className="mt-3" onClick={() => onChange([...value, { kind: 'age', op: 'gt', years: 18 }])}>
        <Plus size={14} /> {t('Добавить условие')}
      </Button>
    </div>
  );
}

/** Атрибут результатов поиска для каждой отмеченной колонки — текстового списка: его значения она и собирает. */
function TextListMapping({ columns, mapping, onChange }: {
  columns: ListColumn[];
  mapping: Readonly<Record<string, string>>;
  onChange: (columnId: string, field: string) => void;
}) {
  if (!columns.length) return null;
  const items = [
    { value: '', label: t('— выберите атрибут —') },
    ...(Object.keys(LEAK_FIELDS) as LeakField[]).map((f) => ({ value: f, label: t(LEAK_FIELDS[f]), icon: attrGlyph(f) })),
  ];
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
        <SearchCheck size={13} className="text-mint" /> {t('Текстовые списки — какой атрибут из результатов поиска собирать:')}
      </div>
      <div className="grid gap-2 sm:grid-cols-[max-content_minmax(0,20rem)] sm:items-center">
        {columns.map((c) => (
          <div key={c.id} className="contents">
            <span className="flex items-center gap-1.5 text-sm font-semibold">
              <AttrGlyph field={c.type} size={13} className="text-mint/70" />
              {columnTitle(c)}
            </span>
            <GlyphSelect
              value={mapping[c.id] ?? ''}
              onChange={(field) => onChange(c.id, field)}
              className={clsx('h-9 w-full', !mapping[c.id] && 'border-danger!')}
              items={items}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function ListPicker({
  title, icon, hint, lists, value, onChange, disabledId, side, children,
}: {
  title: string;
  icon: ReactNode;
  hint: string;
  lists: DataListSummary[];
  value: DataListSummary | null;
  onChange: (id: string) => void;
  /** Список, который здесь выбрать нельзя (исходный — в списке результатов). */
  disabledId?: string;
  /** Настройки справа от выбора списка. */
  side?: ReactNode;
  /** Проверки выбранного списка. */
  children?: ReactNode;
}) {
  return (
    <Card className="animate-fade-up" title={<>{icon} {title}</>}>
      <div className={clsx(side && 'grid gap-x-8 gap-y-4 lg:grid-cols-2')}>
        <div>
          <p className="mb-3 text-sm text-dim">{hint}</p>
          {lists.length ? (
            <Select value={value?.id ?? ''} onChange={(e) => onChange(e.target.value)} className="w-full md:max-w-xl">
              <option value="">{t('— выберите список —')}</option>
              {lists.map((l) => (
                <option key={l.id} value={l.id} disabled={l.id === disabledId && l.id !== value?.id}>
                  {l.title} · {l.rowCount} {tn(l.rowCount, 'строка|строки|строк')}
                  {l.id === disabledId ? ` · ${t('исходный')}` : ''}
                </option>
              ))}
            </Select>
          ) : (
            <div className="font-mono text-xs text-mute">{t('Нет списков, которые вы можете изменять.')}</div>
          )}
        </div>
        {side}
      </div>
      {value && (
        <div className="mt-4 rounded-xl border border-line-soft bg-bg-soft p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Table2 size={16} className="text-mint" />
            <Link to="/lists/$id" params={{ id: value.id }} className="font-bold hover:text-mint">{value.title}</Link>
            {value.role !== 'owner' && <Tag>{value.role === 'editor' ? t('правка') : t('чтение')}</Tag>}
            <VisibilityTag v={value.visibility} />
            <Link to="/lists/$id" params={{ id: value.id }} className="ml-auto text-mute hover:text-mint" title={t('Открыть список')}>
              <ExternalLink size={14} />
            </Link>
          </div>
          <ColumnChips columns={value.columns} className="mt-3" />
          <div className="mt-3 flex gap-4 font-mono text-[11px] text-mute">
            <span><b className="text-dim">{value.rowCount}</b> {tn(value.rowCount, 'строка|строки|строк')}</span>
            <span><b className="text-dim">{value.columns.length}</b> {tn(value.columns.length, 'колонка|колонки|колонок')}</span>
          </div>
        </div>
      )}
      {children}
    </Card>
  );
}

/** Целое ≥ 1 из поля ввода; пусто или не число — null («не задано»). */
const positive = (s: string): number | null => {
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
};

/**
 * Отбор строк исходного списка: с какой строки начать, сколько строк взять и условие допуска — флаг или цветовая
 * метка. Строки, не прошедшие условие или без значения для отмеченных вариантов поиска, пропускаются и в количество
 * не входят (planListRows).
 */
function RowFilterBox({ columns, rowCount, value, onChange }: { columns: ListColumn[]; rowCount: number; value: ListRowFilter; onChange: (f: ListRowFilter) => void }) {
  const condColumns = listConditionColumns(columns);
  const cond = value.cond && condColumns.some((c) => c.id === value.cond!.columnId) ? value.cond : null;
  const condCol = cond ? condColumns.find((c) => c.id === cond.columnId)! : null;
  const isColor = condCol?.type === 'color';
  const colorValue = cond && cond.value !== 'set' && cond.value !== 'unset' ? cond.value : null;
  const tooFar = value.start !== null && value.start > rowCount;

  return (
    <div className="rounded-xl border border-line-soft p-4">
      <div className="mb-3 flex items-center gap-2 font-mono text-xs text-dim">
        <Filter size={13} className="text-mint" /> {t('Отбор строк — необязательно')}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className="block text-xs text-dim">
          {t('С какой строки')}
          <Input
            type="number"
            min={1}
            value={value.start ?? ''}
            placeholder="1"
            onChange={(e) => onChange({ ...value, start: positive(e.target.value) })}
            className="mt-1 h-9 w-full font-mono"
          />
        </label>
        <label className="block text-xs text-dim">
          {t('Сколько строк искать')}
          <Input
            type="number"
            min={1}
            value={value.count ?? ''}
            placeholder={t('все')}
            onChange={(e) => onChange({ ...value, count: positive(e.target.value) })}
            className="mt-1 h-9 w-full font-mono"
          />
        </label>
      </div>
      <div className="mt-3 text-xs text-dim">
        {t('Условие допуска строки')}
        {!condColumns.length && <div className="mt-1 font-mono text-[11px] text-mute">{t('нет колонок «Флаг» и «Цветовая метка»')}</div>}
        <div className={clsx('mt-1 flex flex-wrap items-center gap-2', !condColumns.length && 'hidden')}>
          <GlyphSelect
            value={condCol?.id ?? ''}
            onChange={(id) => {
              const col = condColumns.find((c) => c.id === id);
              onChange({ ...value, cond: col ? { columnId: col.id, value: 'set' } : null });
            }}
            className="h-9 min-w-0 flex-1"
            items={[
              { value: '', label: t('без условия — все строки') },
              ...condColumns.map((c) => ({ value: c.id, label: `${columnTitle(c)} · ${columnTypeLabel(c.type)}`, icon: attrGlyph(c.type) })),
            ]}
          />
          {cond && (
            <Select
              value={colorValue ? 'color' : cond.value}
              onChange={(e) => onChange({ ...value, cond: { ...cond, value: e.target.value === 'color' ? TAG_COLORS[0] : e.target.value } })}
              className="h-9 min-w-0 flex-1"
            >
              <option value="set">{isColor ? t('есть метка любого цвета') : t('флаг поднят')}</option>
              <option value="unset">{isColor ? t('метки нет') : t('флаг снят')}</option>
              {isColor && <option value="color">{t('метка цвета…')}</option>}
            </Select>
          )}
          {colorValue && (
            <ColorMark value={colorValue} editable onChange={(c) => c && onChange({ ...value, cond: { ...cond!, value: c } })} />
          )}
        </div>
      </div>
      <p className="mt-3 text-xs text-mute">
        {t('Строки, не прошедшие условие или без значения для отмеченных вариантов поиска, пропускаются и в количество не входят.')}
      </p>
      {tooFar && <Note tone="danger">{t('Начальная строка больше числа строк в списке ({n}).', { n: rowCount })}</Note>}
    </div>
  );
}

/** Колонки списка результатов кнопками: в какие из них пишет поиск; изначально все, «Все» включает или снимает разом. */
function ColumnToggle({ columns, value, onChange }: { columns: ListColumn[]; value: ReadonlySet<string>; onChange: (ids: Set<string>) => void }) {
  const all = columns.every((c) => value.has(c.id));
  const toggle = (id: string) => {
    const next = new Set(value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
        <Columns3 size={13} className="text-mint" /> {t('Колонки, в которые записывать найденное:')}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => onChange(all ? new Set() : new Set(columns.map((c) => c.id)))} className={chip(all)}>
          {t('Все')}
        </button>
        {columns.map((c) => (
          <button key={c.id} type="button" onClick={() => toggle(c.id)} className={chip(value.has(c.id))} title={columnTypeLabel(c.type)}>
            <AttrGlyph field={c.type} size={12} />
            {columnTitle(c)}
          </button>
        ))}
      </div>
      {!columns.some((c) => value.has(c.id)) && <Note tone="danger">{t('Отметьте хотя бы одну колонку.')}</Note>}
    </div>
  );
}

/** Подпись варианта поиска: вид поиска, у ФИО — с датой рождения или без. */
function variantLabel(v: ListSearchVariant): string {
  if (v.kind === 'name') return v.withBday ? t('ФИО + дата рождения') : t('ФИО без даты рождения');
  return t(SEARCH_KINDS.find((k) => k.id === v.kind)?.label ?? v.kind);
}

/** Варианты поиска по колонкам исходного списка: каждый — отдельный поиск по каждой строке. */
function VariantPicker({
  columns, variants, value, onChange,
}: {
  columns: ListColumn[];
  variants: ListSearchVariant[];
  value: ReadonlySet<string>;
  onChange: (ids: Set<string>) => void;
}) {
  const title = (id: string) => {
    const c = columns.find((x) => x.id === id);
    return c ? `«${columnTitle(c)}»` : '?';
  };
  const toggle = (id: string) => {
    const next = new Set(value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
        <SearchCheck size={13} className="text-mint" /> {t('Варианты поиска — по каждой строке списка:')}
      </div>
      <div className="space-y-1.5">
        {variants.map((v) => (
          <label key={v.id} className="flex cursor-pointer flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
            <input type="checkbox" checked={value.has(v.id)} onChange={() => toggle(v.id)} className="accent-[var(--color-mint)] self-center" />
            <span className="inline-flex items-center gap-1.5 self-center font-semibold">
              <AttrGlyph kind={v.kind} size={14} className="text-mint" />
              {v.withBday && <AttrGlyph field="bdays" size={14} className="-ml-0.5 text-mint" />}
              {variantLabel(v)}
            </span>
            <span className="font-mono text-[11px] text-mute">
              {tn(v.columns.length, 'колонка|колонки|колонок')} {v.columns.map(title).join(' + ')}
            </span>
            {v.withBday && <span className="w-full pl-6 text-xs text-mute">{t('Если в строке нет даты рождения, поиск идёт только по ФИО.')}</span>}
            {v.kind === 'name' && !v.withBday && (
              <span className="w-full pl-6 text-xs text-mute">{t('Без даты рождения совпадений обычно очень много; ФИО нужно полное или «фамилия + оба инициала».')}</span>
            )}
          </label>
        ))}
      </div>
      {!value.size && <Note tone="danger">{t('Отметьте хотя бы один вариант поиска.')}</Note>}
    </div>
  );
}

/** Итог проверки выбранного списка: danger — так искать нельзя, warn — можно, но с выбором, ok — всё в порядке. */
function Note({ tone, children }: { tone: 'danger' | 'warn' | 'ok'; children: ReactNode }) {
  const Icon = tone === 'danger' ? OctagonX : tone === 'warn' ? AlertTriangle : SearchCheck;
  return (
    <div className={clsx('mt-3 flex items-start gap-2 text-sm', tone === 'danger' ? 'text-danger' : tone === 'warn' ? 'text-warn' : 'text-dim')}>
      <Icon size={15} className={clsx('mt-0.5 shrink-0', tone === 'ok' && 'text-mint')} />
      <span>{children}</span>
    </div>
  );
}

function ModeRadio({ value, mode, onChange, children }: { value: ListTargetMode; mode: ListTargetMode | null; onChange: (m: ListTargetMode) => void; children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2">
      <input type="radio" name="list-target-mode" checked={mode === value} onChange={() => onChange(value)} className="accent-[var(--color-mint)]" />
      {children}
    </label>
  );
}
