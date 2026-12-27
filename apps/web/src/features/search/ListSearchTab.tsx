import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from '@tanstack/react-router';
import clsx from 'clsx';
import { AlertTriangle, ArrowDownToLine, ArrowRight, ArrowUpFromLine, CheckCircle2, Columns3, ExternalLink, Filter, Group, ListFilter, ListOrdered, OctagonX, Plus, Search as SearchIcon, SearchCheck, Table2, Ungroup, X } from 'lucide-react';
import {
  LEAK_FIELDS, LIST_CHECK_DEPTH, LIST_PHONE_KINDS, LIST_SEARCH_KINDS, LIST_TEXTLIST, SEARCH_KINDS, TAG_COLORS, listCheckColumns, listChecksProblem, listConditionColumns, listConditionValid, listCopiesProblem, listCopyFits,
  isNameVariant, isPhoneVariant, listMarkColumns, listOpenColumns, listResultColumns, listSearchActive, listSearchColumns, listSearchVariants,
  type DataListSummary, type LeakField, type ListAmbiguity, type ListColumn, type ListPhoneKind, type ListRowFilter, type ListRowJoin, type ListSearchJobView, type ListSearchRequest, type ListSearchVariant, type ListTargetMode,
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
import {
  addToGroup, checkIds, checkWords, editCheck, effectiveMapping, groupChecks, listChecks, newCheckDraft, newCopyDraft, resetCheckColumns, setupFromRequest, ungroupCheck,
  type ListCheckDraft, type ListCopyDraft, type ListSetup,
} from './listSearch.ts';
import { ListPresetButtons } from './ListPresets.tsx';
import { chip } from './chip.ts';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';

// Вкладка «Поиск списком» поиска по атрибутам: значения для поиска берутся из одного списка раздела «Списки»,
// найденное сворачивается в строки и пишется в другой. Здесь — выбор и проверка обоих списков, настройки и запуск;
// сам поиск идёт заданием на сервере (listSearch.*), страница показывает его ход и итог. Задание от страницы не
// зависит: оно ждёт в очереди, если исполнитель занят, переживает перезапуск сервера, а по окончании долгого поиска
// бот присылает сообщение.

export function ListSearchTab({ setup, onSetup, canSearch, toolsSlot }: {
  setup: ListSetup;
  onSetup: (next: ListSetup) => void;
  /** Доступ активен: без него поиск не запускается. */
  canSearch: boolean;
  /** Место в строке вкладок страницы для кнопок «сохранить / загрузить параметры». */
  toolsSlot: HTMLElement | null;
}) {
  const utils = trpc.useUtils();
  const lists = trpc.lists.list.useQuery({ scope: 'all' });
  const current = trpc.listSearch.current.useQuery(undefined, {
    refetchInterval: (q) => (listSearchActive(q.state.data) ? 2000 : false),
    refetchIntervalInBackground: true,
  });
  const job = current.data ?? null;
  /** Поиск не закончен: идёт или ждёт в очереди. */
  const running = listSearchActive(job);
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
  const finished = !!job && !running;
  useEffect(() => {
    if (finished) void utils.lists.invalidate();
  }, [finished, utils]);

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
  // Отмеченные варианты — только существующие: в загруженных параметрах могут быть варианты по колонкам, которых уже нет.
  const variants = setup.variants
    ? new Set(allVariants.filter((v) => setup.variants!.has(v.id)).map((v) => v.id))
    : new Set(allVariants.filter((v) => v.defaultOn).map((v) => v.id));
  const sameList = !!source && !!target && source.id === target.id;
  /** Колонки списка результатов, в которые можно писать: неизменяемые не показываются вовсе. */
  const openColumns = target ? listOpenColumns(target.columns) : [];
  const targetColumns = setup.targetColumns ?? new Set(openColumns.map((c) => c.id));
  const mapping = target ? effectiveMapping(target.columns, setup.mapping) : {};
  const resultColumns = target ? listResultColumns(target.columns, targetColumns, mapping, sameList ? [] : setup.copies) : [];
  // Отмеченные текстовые списки без атрибута — их надо настроить; прочие незаполняемые колонки просто останутся пустыми.
  // Колонки из исходного списка поиск не трогает — их настраивать не надо, даже если они отмечены.
  const copiedColumns = target && !sameList ? target.columns.filter((c) => setup.copies.some((x) => x.to === c.id)) : [];
  const chosenColumns = openColumns.filter((c) => targetColumns.has(c.id) && !copiedColumns.includes(c));
  const unmapped = chosenColumns.filter((c) => c.type === LIST_TEXTLIST && !mapping[c.id]);
  const unfilled = chosenColumns.filter((c) => c.type !== LIST_TEXTLIST && !resultColumns.some((r) => r.id === c.id));

  // Колонки, которые будут заполнены (поиском или из исходного списка), — только по ним и имеют смысл условия фильтра.
  // Найденное дописывается в исходный список — строка в нём уже есть, и условия применимы ко всем её колонкам.
  const filledColumns = target?.columns.filter((c) => sameList || copiedColumns.includes(c) || resultColumns.some((r) => r.id === c.id)) ?? [];
  const checks = listChecks(setup.checks);
  const checksProblem = checks ? listChecksProblem(checks, listCheckColumns(resultColumns, filledColumns.filter((c) => !resultColumns.some((r) => r.id === c.id)))) : null;
  const copiesUnset = setup.copies.some((c) => !c.from || !c.to);
  const copiesProblem = source && target && !copiesUnset ? listCopiesProblem(setup.copies, source.columns, target.columns) : null;

  // Что не настроено — пока список не пуст, параметры нельзя ни запустить, ни сохранить.
  const setupProblems = [
    !source && t('Выберите исходный список.'),
    source && !source.rowCount && t('Исходный список пуст — искать нечего.'),
    source && !!source.rowCount && !variants.size && t('Отметьте хотя бы один вариант поиска.'),
    !setup.phoneKinds.length && allVariants.some((v) => variants.has(v.id) && isPhoneVariant(v)) && t('Отметьте, какие телефоны искать: мобильные, стационарные или все.'),
    source && setup.filter.start !== null && setup.filter.start > source.rowCount && t('Начальная строка больше числа строк в списке ({n}).', { n: source.rowCount }),
    source && setup.filter.cond && !listConditionValid(source.columns, setup.filter.cond.columnId) && t('Колонки условия допуска строки нет в исходном списке.'),
    source && setup.markColumnId && !listMarkColumns(source.columns).some((c) => c.id === setup.markColumnId) && t('Колонки-флага для отметки обработанных строк нет в исходном списке.'),
    source && setup.markColumnId && source.role === 'viewer' && t('Исходный список доступен вам только для чтения — поставить флаг в нём нельзя.'),
    !target && t('Выберите список результатов.'),
    target && !openColumns.length && t('В списке результатов нет колонок, в которые можно писать.'),
    target && openColumns.length > 0 && !chosenColumns.length && t('Отметьте хотя бы одну колонку.'),
    target && unmapped.length > 0 && t('Назначьте атрибут текстовым спискам: {names}.', { names: unmapped.map((c) => `«${columnTitle(c)}»`).join(', ') }),
    target && chosenColumns.length > 0 && !unmapped.length && !resultColumns.length && t('Среди отмеченных колонок нет ни одной, которую заполняет поиск.'),
    target && !sameList && (copiesUnset || copiesProblem === 'column') && t('Выберите обе колонки в каждой строке «Взять из исходного списка» или уберите её.'),
    target && !sameList && copiesProblem === 'type' && t('Флаг и цветовую метку можно взять только в колонку того же типа.'),
    target && !sameList && copiesProblem === 'locked' && t('В неизменяемую колонку нельзя взять значения из исходного списка.'),
    target && !sameList && copiesProblem === 'twice' && t('В одну колонку списка результатов нельзя взять две колонки исходного.'),
    target && !sameList && target.rowCount > 0 && !setup.targetMode && t('Выберите, что делать с имеющимися строками.'),
    !checks && t('Заполните условия фильтра строк результата: возраст, колонку или слова.'),
    target && checksProblem === 'age' && t('Условию по возрасту нужна отмеченная колонка «Дата рождения» в списке результатов.'),
    target && checksProblem === 'column' && t('Условие фильтра ссылается на колонку, которая останется незаполненной.'),
  ].filter((x): x is string => !!x);
  // Что мешает запустить поиск — первая причина показывается рядом с кнопкой.
  const problems = [
    !canSearch && t('Доступ неактивен — поиск недоступен.'),
    running && t('Поиск списком уже идёт — дождитесь его или отмените.'),
    ...setupProblems,
  ].filter((x): x is string => !!x);

  // Настроенные параметры — запрос на поиск; его же запоминает «сохранить параметры». null — настроено не всё.
  const request: ListSearchRequest | null = source && target && checks && !setupProblems.length
    ? {
        sourceId: source.id,
        targetId: target.id,
        variants: [...variants],
        keepUnfound: !sameList && setup.keepUnfound,
        // Правило в форме общее, в запросе — у каждого отмеченного поиска по ФИО.
        ambiguity: setup.nameRule && !sameList ? Object.fromEntries(allVariants.filter((v) => variants.has(v.id) && isNameVariant(v)).map((v) => [v.id, setup.nameRule!])) : {},
        phoneKinds: [...setup.phoneKinds],
        filter: setup.filter,
        markColumnId: setup.markColumnId,
        targetMode: target.rowCount > 0 && !sameList ? setup.targetMode : null,
        columns: chosenColumns.concat(copiedColumns.filter((c) => targetColumns.has(c.id))).map((c) => c.id),
        mapping,
        foldAddrs: resultColumns.filter((c) => c.multi && c.field === 'addrs' && setup.foldAddrs.includes(c.id)).map((c) => c.id),
        copies: (sameList ? [] : setup.copies).map(({ from, to }) => ({ from, to })),
        checks,
      }
    : null;

  const run = () => {
    if (request && !problems.length) start.mutate(request);
  };

  return (
    <div className="space-y-6">
      {toolsSlot && createPortal(<ListPresetButtons request={request} lists={all} onLoad={(params) => onSetup(setupFromRequest(params))} />, toolsSlot)}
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
        onChange={(id) => patch({ sourceId: id, variants: null, nameRule: null, phoneKinds: LIST_PHONE_KINDS, filter: { start: null, count: null, cond: null }, markColumnId: null, copies: [] })}
        side={source ? (
          <RowFilterBox
            columns={source.columns}
            rowCount={source.rowCount}
            value={setup.filter}
            onChange={(filter) => patch({ filter })}
            mark={setup.markColumnId}
            onMark={(markColumnId) => patch({ markColumnId })}
            canEdit={source.role !== 'viewer'}
          />
        ) : null}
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
          <VariantPicker
            columns={source.columns}
            variants={allVariants}
            value={variants}
            onChange={(v) => patch({ variants: v })}
            nameRule={setup.nameRule}
            onNameRule={(nameRule) => patch({ nameRule })}
            phoneKinds={setup.phoneKinds}
            onPhoneKinds={(phoneKinds) => patch({ phoneKinds })}
            keepUnfound={setup.keepUnfound}
            onKeepUnfound={(keepUnfound) => patch({ keepUnfound })}
            inPlace={sameList}
          />
        )}
      </ListPicker>

      <ListPicker
        title={t('Список результатов')}
        icon={<ArrowDownToLine size={13} />}
        hint={t('Куда записывать найденное. Только списки, которые вы можете изменять.')}
        lists={writable}
        value={target}
        // Выбор «очистить / дописать», колонки, переносы и атрибуты текстовых списков относятся к конкретному списку.
        // У другого списка колонки свои: условия фильтра по колонкам остаются на месте, но колонку надо выбрать заново.
        onChange={(id) => patch({ targetId: id, targetMode: null, targetColumns: null, mapping: {}, foldAddrs: [], copies: [], checks: resetCheckColumns(setup.checks) })}
        sourceId={source?.id}
      >
        {target && target.columns.length > 0 && (
          <>
            {sameList && (
              <Note tone="warn">
                {t('Это исходный список: найденное дописывается в ту же строку, по которой шёл поиск, новых строк не будет. Заполненные ячейки не меняются, в текстовые списки добавляются недостающие значения. Если найдено несколько разных вариантов, берётся один — самый полный; чтобы собрать все, сделайте колонку текстовым списком.')}
              </Note>
            )}
            <ColumnToggle columns={openColumns} copied={copiedColumns} value={targetColumns} onChange={(v) => patch({ targetColumns: v })} />
            <TextListMapping
              columns={chosenColumns.filter((c) => c.type === LIST_TEXTLIST)}
              mapping={mapping}
              onChange={(id, field) => patch({ mapping: { ...setup.mapping, [id]: field } })}
              foldAddrs={setup.foldAddrs}
              onFoldAddrs={(id, on) => patch({ foldAddrs: on ? [...setup.foldAddrs, id] : setup.foldAddrs.filter((x) => x !== id) })}
            />
            {!sameList && <SourceCopies
              source={source?.columns ?? null}
              target={openColumns}
              value={setup.copies}
              onAdd={() => source && patch({ copies: [...setup.copies, newCopyDraft(source.columns, unfilled)] })}
              onChange={(copies) => patch({ copies })}
            />}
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

      {/* Фильтр — во всю ширину: группам условий нужно место; кнопка поиска — под ним. */}
      <ResultFilterBox columns={filledColumns} value={setup.checks} onChange={(next) => patch({ checks: next })} />

      <div className="flex flex-wrap items-center justify-end gap-4">
        <span className={clsx('min-w-0 flex-1 text-right text-sm', problems.length ? 'text-mute' : 'text-dim')}>
          {problems[0] ?? t('По каждой строке — поиск в шлюзе (около секунды на запрос); найденное сразу пишется в список результатов.')}
        </span>
        <Button variant="primary" className="h-12 px-6" onClick={run} disabled={problems.length > 0 || start.isPending}>
          {start.isPending ? <Spinner className="border-mint-ink/30 border-t-mint-ink" /> : <><SearchIcon size={16} /> {t('Искать по списку')}</>}
        </Button>
      </div>

      <ProgressDialog
        open={running && !hidden}
        title={t('Поиск списком')}
        value={job && job.state === 'running' && job.total ? job.done / job.total : null}
        status={!job ? t('Запуск…')
          : job.state === 'queued' ? t('В очереди: поиск пойдёт, когда освободится исполнитель')
          : t('Обработано строк: {done} из {total}', { done: job.done, total: job.total })}
        detail={job ? [jobStats(job), jobWorker(job)].filter(Boolean).join(' · ') : undefined}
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
    job.ambiguous ? t('неоднозначных ФИО: {n}', { n: job.ambiguous }) : '',
    job.bare ? t('только исходные данные: {n}', { n: job.bare }) : '',
    job.marked ? t('отмечено флагом: {n}', { n: job.marked }) : '',
    job.skipped ? t('пропущено: {n}', { n: job.skipped }) : '',
    job.truncated ? t('неполных ответов: {n}', { n: job.truncated }) : '',
    job.errors ? t('ошибок: {n}', { n: job.errors }) : '',
  ].filter(Boolean).join(' · ');
}

/** «исполняет воркер «Домашний»» — когда задание идёт не на сервере сайта, а у внешнего воркера. */
function jobWorker(job: ListSearchJobView): string {
  return job.worker && job.state === 'running' ? t('исполняет воркер «{name}»', { name: job.worker }) : '';
}

/** Состояние поиска списком над настройками: идущий со свёрнутым окном или итог последнего. */
function JobCard({ job, onShow, onCancel, onDismiss, busy }: {
  job: ListSearchJobView;
  onShow: () => void;
  onCancel: () => void;
  onDismiss: () => void;
  busy: boolean;
}) {
  const running = listSearchActive(job);
  const title = job.state === 'queued' ? t('Поиск списком ждёт в очереди')
    : running ? t('Идёт поиск списком')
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
        {jobWorker(job) && <> · {jobWorker(job)}</>}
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
  { id: 'words:any', label: 'Колонка содержит' },
] as const;

/** Вид условия для выпадающего списка (CHECK_KINDS.id). */
const checkKindId = (c: Exclude<ListCheckDraft, { kind: 'group' }>) => (c.kind === 'words' ? 'words:any' : `${c.kind}:${c.op}`);

/**
 * Фильтр словами, со скобками: «(«СНИЛС» заполнена ИЛИ «ИНН» заполнена) И возраст > 18». Скобки стоят у групп и
 * у цепочек «И» рядом с «ИЛИ» — так порядок действий виден без знания, что «И» связывает сильнее.
 */
function checksFormula(rules: readonly ListCheckDraft[], columns: readonly ListColumn[]): string {
  const one = (c: ListCheckDraft): string => {
    if (c.kind === 'group') return c.rules.length > 1 ? `(${checksFormula(c.rules, columns)})` : checksFormula(c.rules, columns);
    if (c.kind === 'age') return c.op === 'gt' ? t('возраст > {n}', { n: c.years ?? '?' }) : t('возраст < {n}', { n: c.years ?? '?' });
    const column = columns.find((x) => x.id === c.columnId);
    const name = column ? columnTitle(column) : '?';
    if (c.kind === 'words') return t('«{name}» содержит [{words}]', { name, words: checkWords(c.text)?.join(', ') ?? '?' });
    return c.op === 'filled' ? t('«{name}» заполнена', { name }) : t('«{name}» пуста', { name });
  };
  const chains: string[][] = [];
  rules.forEach((c, i) => {
    if (i === 0 || c.join === 'or') chains.push([]);
    chains.at(-1)!.push(one(c));
  });
  return chains
    .map((chain) => (chain.length > 1 && chains.length > 1 ? `(${chain.join(` ${t('И')} `)})` : chain.join(` ${t('И')} `)))
    .join(` ${t('ИЛИ')} `);
}

/**
 * Фильтр строк, добавляемых в список результатов: дерево условий — возраст больше / меньше стольких лет (по колонке
 * даты рождения), колонка пуста / заполнена. Перед каждым условием и группой, кроме первых, — связка «И» / «ИЛИ»;
 * отмеченные чекбоксами условия одного уровня собираются в группу (скобки). columns — колонки, которые поиск заполняет.
 */
function ResultFilterBox({ columns, value, onChange }: { columns: ListColumn[]; value: ListCheckDraft[]; onChange: (next: ListCheckDraft[]) => void }) {
  // Отметки для группировки: живут здесь; отметки убранных условий не считаются.
  const [marks, setMarks] = useState<ReadonlySet<string>>(new Set());
  const ids = checkIds(value);
  const picked = new Set(ids.filter((id) => marks.has(id)));
  const grouped = picked.size >= 2 ? groupChecks(value, picked) : null;
  const pick = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setMarks(next);
  };
  return (
    <div className="rounded-2xl border border-line p-5">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
        <ListFilter size={13} className="text-mint" /> {t('Фильтр строк результата — необязательно')}
      </div>
      {value.length ? (
        <>
          <p className="mb-1 text-xs text-mute">{t('В список результатов попадут только строки, для которых выполнено:')}</p>
          <p className="mb-2 font-mono text-xs text-text">{checksFormula(value, columns)}</p>
          <p className="mb-3 text-xs text-mute">
            {t('Связка «И» / «ИЛИ» перед условием переключается щелчком; «И» связывает сильнее, чем «ИЛИ». Другой порядок задаёт группа: отметьте условия чекбоксами и сгруппируйте. Строка без даты рождения условие по возрасту не проходит.')}
          </p>
        </>
      ) : (
        <p className="mb-3 text-xs text-mute">{t('Условий нет — в список результатов записываются все найденные строки.')}</p>
      )}
      <CheckRows
        rules={value}
        columns={columns}
        picked={picked}
        onPick={pick}
        onEdit={(id, fn) => onChange(editCheck(value, id, fn))}
        onUngroup={(id) => onChange(ungroupCheck(value, id))}
        onAdd={(id) => onChange(addToGroup(value, id, newCheckDraft()))}
      />
      <div className="mt-3 flex flex-wrap items-center gap-1">
        <Button size="sm" variant="ghost" onClick={() => onChange([...value, newCheckDraft()])}>
          <Plus size={14} /> {t('Добавить условие')}
        </Button>
        {ids.length >= 2 && (
          <Button
            size="sm"
            variant="ghost"
            disabled={!grouped}
            title={t('Собрать отмеченные чекбоксами условия в группу — в скобки')}
            onClick={() => {
              if (!grouped) return;
              onChange(grouped);
              setMarks(new Set());
            }}
          >
            <Group size={14} /> {t('Сгруппировать отмеченные')}
          </Button>
        )}
      </div>
      {picked.size >= 2 && !grouped && (
        <p className="mt-2 text-xs text-warn">
          {t('Отмеченное нельзя собрать в группу: условия должны быть на одном уровне (не в разных группах и не вся группа целиком), а группы вкладываются не глубже {n}.', { n: LIST_CHECK_DEPTH })}
        </p>
      )}
    </div>
  );
}

/** Связка с предыдущим условием — кнопка-переключатель «И» / «ИЛИ»; у первого условия уровня на её месте пусто. */
function JoinToggle({ first, value, onChange }: { first: boolean; value: ListRowJoin; onChange: (join: ListRowJoin) => void }) {
  if (first) return <span className="w-14 shrink-0" />;
  return (
    <button
      type="button"
      onClick={() => onChange(value === 'and' ? 'or' : 'and')}
      title={t('Связка с предыдущим условием — щёлкните, чтобы сменить')}
      className={clsx(
        'h-9 w-14 shrink-0 cursor-pointer rounded-lg border font-mono text-xs font-bold transition',
        value === 'and' ? 'border-mint/40 text-mint hover:border-mint' : 'border-warn/50 text-warn hover:border-warn',
      )}
    >
      {value === 'and' ? t('И') : t('ИЛИ')}
    </button>
  );
}

/** Условия и группы одного уровня: связка, само условие (или рамка группы с её условиями), удаление, отметка. */
function CheckRows({ rules, columns, picked, onPick, onEdit, onUngroup, onAdd }: {
  rules: readonly ListCheckDraft[];
  columns: ListColumn[];
  picked: ReadonlySet<string>;
  onPick: (id: string) => void;
  onEdit: (id: string, fn: (c: ListCheckDraft) => ListCheckDraft | null) => void;
  onUngroup: (id: string) => void;
  onAdd: (groupId: string) => void;
}) {
  const setKind = (c: ListCheckDraft, id: string) => {
    const [kind, op] = id.split(':') as ['age' | 'column' | 'words', string];
    const base = { id: c.id, join: c.join };
    // Колонка при смене вида условия остаётся той же, слова — тоже.
    const columnId = c.kind === 'column' || c.kind === 'words' ? c.columnId : columns[0]?.id ?? '';
    onEdit(c.id, (): ListCheckDraft => {
      if (kind === 'age') return { ...base, kind, op: op as 'gt' | 'lt', years: c.kind === 'age' ? c.years : 18 };
      if (kind === 'words') return { ...base, kind, columnId, text: c.kind === 'words' ? c.text : '' };
      return { ...base, kind, op: op as 'empty' | 'filled', columnId };
    });
  };
  const tail = (c: ListCheckDraft, group: boolean) => (
    <>
      <button
        type="button"
        onClick={() => onEdit(c.id, () => null)}
        title={group ? t('Убрать группу со всеми условиями') : t('Убрать условие')}
        className={clsx('cursor-pointer text-mute transition hover:text-danger', group && 'mt-2.5')}
      >
        <X size={15} />
      </button>
      <input
        type="checkbox"
        checked={picked.has(c.id)}
        onChange={() => onPick(c.id)}
        title={t('Отметить для группировки')}
        className={clsx('cursor-pointer accent-[var(--color-mint)]', group && 'mt-3')}
      />
    </>
  );
  return (
    <div className="space-y-2">
      {rules.map((c, i) => {
        const join = <JoinToggle first={i === 0} value={c.join} onChange={(next) => onEdit(c.id, (x) => ({ ...x, join: next }))} />;
        if (c.kind === 'group') {
          return (
            <div key={c.id} className="flex items-start gap-2">
              {join}
              <div className={clsx('min-w-0 rounded-xl border border-l-2 p-3', picked.has(c.id) ? 'border-mint/60' : 'border-line border-l-mint/50')}>
                <CheckRows rules={c.rules} columns={columns} picked={picked} onPick={onPick} onEdit={onEdit} onUngroup={onUngroup} onAdd={onAdd} />
                <div className="mt-2 flex flex-wrap gap-1">
                  <Button size="sm" variant="ghost" onClick={() => onAdd(c.id)}>
                    <Plus size={14} /> {t('Добавить в группу')}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => onUngroup(c.id)} title={t('Убрать скобки: условия группы встанут на её место')}>
                    <Ungroup size={14} /> {t('Разгруппировать')}
                  </Button>
                </div>
              </div>
              {tail(c, true)}
            </div>
          );
        }
        return (
          <div key={c.id} className="flex flex-wrap items-center gap-2">
            {join}
            <Select value={checkKindId(c)} onChange={(e) => setKind(c, e.target.value)} className="h-9">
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
                    onEdit(c.id, () => ({ ...c, years: Number.isFinite(n) && n >= 0 && n <= 150 ? n : null }));
                  }}
                  className={clsx('h-9 w-24! font-mono', c.years === null && 'border-danger!')}
                />
                <span className="text-sm text-dim">{t('лет')}</span>
              </>
            ) : (
              <GlyphSelect
                value={c.columnId}
                onChange={(columnId) => onEdit(c.id, () => ({ ...c, columnId }))}
                className={clsx('h-9 min-w-48', !columns.some((x) => x.id === c.columnId) && 'border-danger!')}
                placeholder={t('— выберите колонку —')}
                items={columns.map((x) => ({ value: x.id, label: columnTitle(x), icon: attrGlyph(x.type) }))}
              />
            )}
            {c.kind === 'words' && (
              <Input
                value={c.text}
                onChange={(e) => onEdit(c.id, () => ({ ...c, text: e.target.value }))}
                placeholder={t('слова через запятую')}
                title={t('Слова через запятую. Условие выполнено, если в колонке есть хотя бы одно из них — целым словом, а не частью слова, без учёта регистра.')}
                className={clsx('h-9 w-auto! min-w-48 max-w-96 flex-1', !checkWords(c.text) && 'border-danger!')}
              />
            )}
            {tail(c, false)}
          </div>
        );
      })}
    </div>
  );
}

/** Атрибут результатов поиска для каждой отмеченной колонки — текстового списка: его значения она и собирает. */
function TextListMapping({ columns, mapping, onChange, foldAddrs, onFoldAddrs }: {
  columns: ListColumn[];
  mapping: Readonly<Record<string, string>>;
  onChange: (columnId: string, field: string) => void;
  foldAddrs: readonly string[];
  onFoldAddrs: (columnId: string, on: boolean) => void;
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
      <div className="grid gap-2 sm:grid-cols-[max-content_minmax(0,20rem)_max-content] sm:items-center">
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
            {mapping[c.id] === 'addrs' ? (
              <label
                className="flex cursor-pointer items-center gap-2 text-sm sm:ml-1"
                title={t('Один адрес, записанный по-разному или не полностью, попадёт в список один раз — в самом полном виде. Например, «Краснодар» и «Краснодарский край» не добавляются, если есть «Краснодарский кр, г.Краснодар». Фильтр строк результата видит уже свёрнутые адреса.')}
              >
                <input type="checkbox" checked={foldAddrs.includes(c.id)} onChange={(e) => onFoldAddrs(c.id, e.target.checked)} className="shrink-0 accent-[var(--color-mint)]" />
                {t('Сворачивать адреса')}
              </label>
            ) : <span className="hidden sm:block" />}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Колонки результата, которые берутся из исходного списка: слева — колонка исходного списка, справа — куда. Каждая
 * найденная строка получает значения той строки исходного списка, по которой она найдена. source = null — исходный
 * список ещё не выбран.
 */
function SourceCopies({ source, target, value, onAdd, onChange }: {
  source: ListColumn[] | null;
  target: ListColumn[];
  value: ListCopyDraft[];
  onAdd: () => void;
  onChange: (next: ListCopyDraft[]) => void;
}) {
  const option = (c: ListColumn) => ({ value: c.id, label: columnTitle(c), icon: attrGlyph(c.type) });
  const edit = (id: string, p: Partial<ListCopyDraft>) => onChange(value.map((x) => (x.id === id ? { ...x, ...p } : x)));
  return (
    <div className="mt-4">
      {value.length > 0 && (
        <>
          <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
            <ArrowUpFromLine size={13} className="text-mint" /> {t('Из исходного списка без изменений — колонка исходного списка и колонка результата:')}
          </div>
          <div className="space-y-2">
            {value.map((x) => {
              const from = source?.find((c) => c.id === x.from);
              const to = target.find((c) => c.id === x.to);
              // Куда можно взять: подходящего типа и не занятые другим переносом.
              const free = target.filter((c) => (!from || listCopyFits(from.type, c.type)) && !value.some((y) => y.id !== x.id && y.to === c.id));
              return (
                <div key={x.id} className="flex items-center gap-2">
                  <GlyphSelect
                    value={x.from}
                    onChange={(id) => {
                      const next = source?.find((c) => c.id === id);
                      edit(x.id, { from: id, ...(next && to && !listCopyFits(next.type, to.type) ? { to: '' } : {}) });
                    }}
                    className={clsx('h-9 min-w-0 max-w-80 flex-1', !from && 'border-danger!')}
                    placeholder={t('— исходный список —')}
                    items={(source ?? []).map(option)}
                  />
                  <ArrowRight size={15} className="shrink-0 text-mute" />
                  <GlyphSelect
                    value={x.to}
                    onChange={(id) => edit(x.id, { to: id })}
                    className={clsx('h-9 min-w-0 max-w-80 flex-1', !to && 'border-danger!')}
                    placeholder={t('— список результатов —')}
                    items={free.map(option)}
                  />
                  <button
                    type="button"
                    onClick={() => onChange(value.filter((y) => y.id !== x.id))}
                    title={t('Не брать эту колонку')}
                    className="cursor-pointer text-mute transition hover:text-danger"
                  >
                    <X size={15} />
                  </button>
                </div>
              );
            })}
          </div>
        </>
      )}
      <Button
        size="sm"
        className={clsx(value.length > 0 && 'mt-2')}
        onClick={onAdd}
        disabled={!source || value.length >= target.length}
        title={source ? t('Перенести колонку исходного списка в каждую найденную по его строке строку результата') : t('Сначала выберите исходный список')}
      >
        <Plus size={14} /> {t('Взять из исходного списка')}
      </Button>
    </div>
  );
}

function ListPicker({
  title, icon, hint, lists, value, onChange, sourceId, side, children,
}: {
  title: string;
  icon: ReactNode;
  hint: string;
  lists: DataListSummary[];
  value: DataListSummary | null;
  onChange: (id: string) => void;
  /** Исходный список среди списков результатов: выбрать можно, но он выделен жёлтым — найденное допишется в него самого. */
  sourceId?: string;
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
            <Select value={value?.id ?? ''} onChange={(e) => onChange(e.target.value)} className={clsx('w-full md:max-w-xl', value && value.id === sourceId && 'text-warn!')}>
              <option value="" className="text-text">{t('— выберите список —')}</option>
              {lists.map((l) => (
                <option key={l.id} value={l.id} className={l.id === sourceId ? 'text-warn' : 'text-text'}>
                  {l.title} · {l.rowCount} {tn(l.rowCount, 'строка|строки|строк')}
                  {l.id === sourceId ? ` · ${t('исходный')}` : ''}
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
function RowFilterBox({ columns, rowCount, value, onChange, mark, onMark, canEdit }: {
  columns: ListColumn[];
  rowCount: number;
  value: ListRowFilter;
  onChange: (f: ListRowFilter) => void;
  /** Колонка-флаг, которой отмечаются обработанные строки; null — не отмечать. */
  mark: string | null;
  onMark: (columnId: string | null) => void;
  /** Исходный список можно править: без этого флаг в нём не поставить. */
  canEdit: boolean;
}) {
  const markColumns = listMarkColumns(columns);
  const markCol = markColumns.find((c) => c.id === mark) ?? null;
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
      <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-line-soft pt-3 text-sm">
        <label className={clsx('flex items-center gap-2', markColumns.length && canEdit ? 'cursor-pointer' : 'text-mute')}>
          <input
            type="checkbox"
            checked={mark !== null}
            disabled={mark === null && (!markColumns.length || !canEdit)}
            // По умолчанию — флаг из условия допуска: «флаг снят» + отметка обработанных и дают продолжение поиска.
            onChange={(e) => onMark(e.target.checked ? (markColumns.find((c) => c.id === value.cond?.columnId) ?? markColumns[0])?.id ?? null : null)}
            className="accent-[var(--color-mint)]"
          />
          {t('Если все результаты поиска попали в результирующий список — установить флаг:')}
        </label>
        {mark !== null && (
          <GlyphSelect
            value={markCol?.id ?? ''}
            onChange={(id) => onMark(id)}
            className={clsx('h-9 min-w-40', !markCol && 'border-danger!')}
            placeholder={t('— выберите колонку —')}
            items={markColumns.map((c) => ({ value: c.id, label: columnTitle(c), icon: attrGlyph(c.type) }))}
          />
        )}
      </div>
      {!markColumns.length ? (
        <div className="mt-1 font-mono text-[11px] text-mute">{t('в исходном списке нет колонок «Флаг»')}</div>
      ) : !canEdit ? (
        <div className="mt-1 font-mono text-[11px] text-mute">{t('исходный список доступен вам только для чтения')}</div>
      ) : mark !== null && (
        <p className="mt-1.5 text-xs text-mute">
          {t('Флаг поднимается у строки, по которой все поиски прошли без ошибок и всё найденное записано (отсеянное фильтром не в счёт; ничего не найдено — тоже обработано). С условием допуска «флаг снят» повторный поиск такие строки пропустит.')}
        </p>
      )}
      {tooFar && <Note tone="danger">{t('Начальная строка больше числа строк в списке ({n}).', { n: rowCount })}</Note>}
    </div>
  );
}

/**
 * Колонки списка результатов кнопками: в какие из них пишет поиск; изначально все, «Все» включает или снимает разом.
 * copied — берутся из исходного списка: поиск в них не пишет, поэтому кнопок у них нет.
 */
function ColumnToggle({ columns: target, copied, value, onChange }: {
  columns: ListColumn[];
  copied: readonly ListColumn[];
  value: ReadonlySet<string>;
  onChange: (ids: Set<string>) => void;
}) {
  const columns = target.filter((c) => !copied.includes(c));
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
      {!columns.length && !copied.length ? <Note tone="danger">{t('Все колонки этого списка неизменяемые — писать найденное некуда.')}</Note> : !columns.some((c) => value.has(c.id)) && <Note tone="danger">{t('Отметьте хотя бы одну колонку.')}</Note>}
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
  columns, variants, value, onChange, nameRule, onNameRule, phoneKinds, onPhoneKinds, keepUnfound, onKeepUnfound, inPlace,
}: {
  columns: ListColumn[];
  variants: ListSearchVariant[];
  value: ReadonlySet<string>;
  onChange: (ids: Set<string>) => void;
  /** Правило единственного варианта — общее для отмеченных поисков по ФИО; без них помнится, но не действует. */
  nameRule: ListAmbiguity | null;
  onNameRule: (rule: ListAmbiguity | null) => void;
  /** Какие телефоны искать — общее для отмеченных поисков по телефону; без них помнится, но не действует. */
  phoneKinds: readonly ListPhoneKind[];
  onPhoneKinds: (kinds: readonly ListPhoneKind[]) => void;
  /** Строки без результата и без поиска — писать ли их данными исходного списка; относится ко всем вариантам. */
  keepUnfound: boolean;
  onKeepUnfound: (on: boolean) => void;
  /** Найденное пишется в сам исходный список: по ФИО — только единственный вариант, строк «из исходных данных» нет. */
  inPlace: boolean;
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
  // Отмечен ли по той же колонке ФИО парный вариант: вместе они ищут иначе, чем порознь (listRowQueries).
  const pairOn = (v: ListSearchVariant, withBday: boolean) =>
    variants.some((x) => x.kind === 'name' && x.withBday === withBday && x.columns[0] === v.columns[0] && value.has(x.id));
  const plainOn = (v: ListSearchVariant) => pairOn(v, false);
  const datedOn = (v: ListSearchVariant) => pairOn(v, true);
  // Общие чекбоксы поисков по ФИО стоят под последним из них, поисков по телефону — тоже.
  const lastName = variants.findLast(isNameVariant);
  const lastPhone = variants.findLast(isPhoneVariant);
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-dim">
        <SearchCheck size={13} className="text-mint" /> {t('Варианты поиска — по каждой строке списка:')}
      </div>
      <div className="space-y-1.5">
        {variants.map((v) => (
          <div key={v.id} className="space-y-1.5">
            <label className="flex cursor-pointer flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
              <input type="checkbox" checked={value.has(v.id)} onChange={() => toggle(v.id)} className="accent-[var(--color-mint)] self-center" />
              <span className="inline-flex items-center gap-1.5 self-center font-semibold">
                <AttrGlyph kind={v.kind} size={14} className="text-mint" />
                {v.withBday && <AttrGlyph field="bdays" size={14} className="-ml-0.5 text-mint" />}
                {variantLabel(v)}
              </span>
              <span className="font-mono text-[11px] text-mute">
                {tn(v.columns.length, 'колонка|колонки|колонок')} {v.columns.map(title).join(' + ')}
              </span>
              {v.withBday && (
                <span className="w-full pl-6 text-xs text-mute">
                  {plainOn(v) ? t('Если в строке нет даты рождения, поиск идёт только по ФИО.') : t('Если в строке нет даты рождения, поиск по ФИО не идёт. Чтобы искать и такие строки, отметьте ещё «ФИО без даты рождения».')}
                </span>
              )}
              {v.kind === 'name' && !v.withBday && (
                <span className="w-full pl-6 text-xs text-mute">
                  {datedOn(v) && <>{t('Только по строкам, в которых нет даты рождения.')} </>}
                  {t('Без даты рождения совпадений обычно очень много; ФИО нужно полное или «фамилия + оба инициала».')}
                </span>
              )}
            </label>
            {v === lastName && (
              <SingleRule enabled={variants.some((x) => isNameVariant(x) && value.has(x.id))} inPlace={inPlace} value={inPlace ? 'skip' : nameRule} onChange={onNameRule} />
            )}
            {v === lastPhone && (
              <PhoneKinds enabled={variants.some((x) => isPhoneVariant(x) && value.has(x.id))} value={phoneKinds} onChange={onPhoneKinds} />
            )}
          </div>
        ))}
      </div>
      {!inPlace && <label className="mt-3 flex cursor-pointer items-start gap-2 text-sm">
        <input type="checkbox" checked={keepUnfound} onChange={(e) => onKeepUnfound(e.target.checked)} className="mt-1 shrink-0 accent-[var(--color-mint)]" />
        <span className="min-w-0">
          <span className="block">{t('Добавлять только данные из исходного списка, если ничего не найдено или исходная строка отфильтрована')}</span>
          <span className="mt-0.5 block text-xs text-mute">{t('Строка, по которой ничего не нашлось или искать нечего (нет значения для отмеченных вариантов поиска — например, ФИО, которое шлюз не примет, или телефон неотмеченного вида), даст строку со значениями, по которым идёт поиск, и колонками «Взять из исходного списка». Без этой отметки такие строки в результат не попадают. Строки, не прошедшие условие допуска, не добавляются.')}</span>
        </span>
      </label>}
      {!value.size && <Note tone="danger">{t('Отметьте хотя бы один вариант поиска.')}</Note>}
    </div>
  );
}

/**
 * Два вложенных чекбокса под поисками по ФИО, общие для варианта с датой рождения и без: писать только
 * единственного человека и что делать, если он не один.
 */
function SingleRule({ enabled, inPlace, value, onChange }: { enabled: boolean; inPlace: boolean; value: ListAmbiguity | null; onChange: (rule: ListAmbiguity | null) => void }) {
  const single = enabled && value !== null;
  const box = (on: boolean, able: boolean, title: string, hint: string, set: (on: boolean) => void) => (
    <label className={clsx('flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm', able ? 'cursor-pointer' : 'opacity-50')}>
      <input type="checkbox" checked={on} disabled={!able} onChange={(e) => set(e.target.checked)} className="accent-[var(--color-mint)] self-center" />
      <span>{title}</span>
      <span className="w-full pl-6 text-xs text-mute">{hint}</span>
    </label>
  );
  return (
    <div className="space-y-1.5 pl-6 pt-1.5">
      <div className={clsx('font-mono text-[11px] text-mute', !enabled && 'opacity-50')}>{t('Для поиска по ФИО — с датой рождения и без:')}</div>
      {box(single, enabled && !inPlace, t('Добавлять в результат при единственном варианте'),
        inPlace ? t('При записи в исходный список действует всегда: если людей с таким ФИО несколько, в строку ничего не пишется.') : t('Найденное по ФИО записывается, только если в нём один вариант «ФИО + дата рождения», — одной строкой: если в записях расходится, например, ИНН, берётся самое частое значение.'),
        (on) => onChange(on ? 'skip' : null))}
      {!inPlace && <div className="pl-6">
        {box(single && value === 'source', single, t('Добавлять только данные из исходного списка при неоднозначности'),
          t('Если вариантов несколько (при поиске без даты — и если даты рождения нет ни в одной записи), добавится строка с ФИО, датой рождения, с которой шёл поиск, и колонками «Взять из исходного списка». Без этой отметки не добавится ничего.'),
          (on) => onChange(on ? 'source' : 'skip'))}
      </div>}
    </div>
  );
}

/** Два вложенных чекбокса под поиском по телефону: какие номера исходного списка искать; остальные пропускаются. */
function PhoneKinds({ enabled, value, onChange }: { enabled: boolean; value: readonly ListPhoneKind[]; onChange: (kinds: readonly ListPhoneKind[]) => void }) {
  const box = (kind: ListPhoneKind, title: string, hint?: string) => (
    <label className={clsx('flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm', enabled ? 'cursor-pointer' : 'opacity-50')}>
      <input
        type="checkbox"
        checked={value.includes(kind)}
        disabled={!enabled}
        onChange={(e) => onChange(LIST_PHONE_KINDS.filter((k) => (k === kind ? e.target.checked : value.includes(k))))}
        className="accent-[var(--color-mint)] self-center"
      />
      <span>{title}</span>
      {hint && <span className="font-mono text-[11px] text-mute">{hint}</span>}
    </label>
  );
  return (
    <div className="space-y-1.5 pl-6">
      {box('mobile', t('Мобильные (+79...)'))}
      {box('landline', t('Стационарные'), t('и все остальные номера'))}
      {enabled && !value.length && <Note tone="danger">{t('Отметьте, какие телефоны искать: мобильные, стационарные или все.')}</Note>}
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
