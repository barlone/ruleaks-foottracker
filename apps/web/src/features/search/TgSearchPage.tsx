import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { AtSign, CalendarDays, Clock, FileText, Gauge, MessageSquare, Reply, ReplyAll, Send, SmilePlus, TextSearch, UserRound, UserSearch, type LucideIcon } from 'lucide-react';
import {
  TG_MODES, checkFulltext, findTgMode, fulltextHighlight, isTgGroupId, parseTgUser, TG_GROUP_ID_PROBLEM, tgNameProblem,
  type TgComment, type TgGroup, type TgModeId, type TgMonthActivity, type TgNamesResult, type TgNamesSource, type TgUser, type TgUserMsgs, type TgWeekActivity,
} from '@ft/shared';
import { Button, Card, Empty, Input, Spinner, Tag } from '../../components/ui.tsx';
import { ActionsMenu, type MenuItem } from '../../components/ActionsMenu.tsx';
import { trpc, type RouterOutputs } from '../../lib/trpc.ts';
import { codeText, errorText } from '../../lib/errors.ts';
import { fmtUtc } from '../../lib/format.ts';
import { currentLang, locale, t, tn, tx } from '../../lib/i18n.ts';
import { TgPdfDialog } from './TgPdfDialog.tsx';
import { AddToDossierDialog, type PendingPost, type PendingValue } from './AddToDossierDialog.tsx';
import { BackToList } from './BackToList.tsx';
import { listPlace, type ListPlace } from '../lists/lists.ts';
import { JobStatus, ModeTabs, ResultBar, SearchLayout } from './common.tsx';
import { useFormOfJob, useRunOnMount, useSearchJob } from './job.ts';
import { CommentList, MonthActivity, MultiUserList, NamedUserList, WeekActivity } from './TgResults.tsx';
import { ckey, commentToPost, commentsPeriod } from './tgPosts.ts';
import { PindexProgress } from './PindexPanel.tsx';
import { usePindexSearch } from './usePindexSearch.ts';
import { TrackButton } from '../trackings/TrackButton.tsx';

type Job = RouterOutputs['search']['job'];

/** Запрос словами из checkFulltext (НЕ / И / ИЛИ между словами) на языке интерфейса: [НЕ, И, ИЛИ]. */
const EXPLAIN_WORDS: Partial<Record<ReturnType<typeof currentLang>, [string, string, string]>> = {
  en: ['NOT ', ' AND ', ' OR '],
  uk: ['НЕ ', ' І ', ' АБО '], // i18n-ignore
};

function explainText(s: string): string {
  const w = EXPLAIN_WORDS[currentLang()];
  if (!w) return s;
  return s.replace(/(^|[\s(])НЕ /g, `$1${w[0]}`).replaceAll(' ИЛИ ', w[2]).replaceAll(' И ', w[1]); // i18n-ignore
}

const MODE_ICONS: Record<TgModeId, LucideIcon> = {
  comments: MessageSquare,
  likes: SmilePlus,
  his_answers: Reply,
  answers_to_him: ReplyAll,
  month_activity: CalendarDays,
  week_activity: Clock,
  fulltext: TextSearch,
  byname: UserSearch,
};

/** Место в списке, из которого пришли: ссылка «← в список …» переживает новый поиск и открытие истории. */
const cameFrom = (s: ListPlace & { list?: string }) => ({ list: s.list, ...listPlace(s) });

/** «Поиск в Telegram» — /tgsearch бота. */
export function TgSearchPage() {
  const params = useSearch({ from: '/search/telegram' });
  const navigate = useNavigate({ from: '/search/telegram' });
  const me = trpc.auth.me.useQuery();
  const utils = trpc.useUtils();
  const [mode, setMode] = useState<TgModeId>(params.mode && findTgMode(params.mode as TgModeId) ? (params.mode as TgModeId) : 'comments');
  const [value, setValue] = useState(params.q ?? '');
  const jobId = params.job ?? null;
  const info = findTgMode(mode)!;

  const start = trpc.search.start.useMutation({
    onSuccess: () => void utils.search.recent.invalidate({ section: 'tg' }),
  });
  const job = useSearchJob(jobId);
  const started = useRef<string | null>(null);
  // Открыли поиск из истории — вкладка режима и поле запроса как у него.
  useFormOfJob(job.data, started, (j) => {
    if (findTgMode(j.kind)) setMode(j.kind as TgModeId);
    setValue(j.query);
  });

  function run(m: TgModeId = mode, v = value) {
    if (start.isPending || !v.trim()) return; // двойной щелчок по кандидату не начинает два поиска
    setMode(m);
    setValue(v);
    void navigate({ search: (prev) => ({ mode: m, q: v, ...cameFrom(prev) }) });
    start.mutate({ section: 'tg', mode: m, value: v.trim() }, {
      onSuccess: (j) => {
        started.current = j.id;
        void navigate({ search: (prev) => ({ ...prev, job: j.id }), replace: true });
      },
    });
  }

  // mode — уже проверенный: неизвестный вид из адреса заменён обычным.
  useRunOnMount(() => run(mode, params.q!), !!(params.q && params.mode && !params.job), !!me.data?.access.active);

  const badName = info.input === 'name' && value.trim() ? tgNameProblem(value) : null;
  const who = info.input === 'user' && value.trim() ? parseTgUser(value) : null;
  // Полнотекстовый: как выражение поймёт поиск (websearch_to_tsquery в PostgreSQL) и что в нём не сработает.
  // Разбор — через 300 мс после последнего нажатия, чтобы не мешать набору.
  const [ftValue, setFtValue] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setFtValue(value), 300);
    return () => clearTimeout(t);
  }, [value]);
  const ft = useMemo(() => (info.input === 'text' && ftValue.trim() ? checkFulltext(ftValue) : null), [info.input, ftValue]);
  // Стабильная ссылка на run: иначе блок результатов перерисовывался бы на каждое нажатие клавиши.
  const runRef = useRef(run);
  runRef.current = run;
  const onRun = useCallback((m: TgModeId, v: string) => runRef.current(m, v), []);
  const disabled = !me.data?.access.active;

  return (
    <SearchLayout
      section="tg"
      title={t('Поиск в Telegram')}
      titleExtra={params.list && <BackToList id={params.list} place={listPlace(params)} />}
      subtitle={t('Комментарии, реакции, ответы и активность пользователя в открытых группах и каналах.')}
      activeId={jobId}
      onOpen={(id) => void navigate({ search: (prev) => ({ ...cameFrom(prev), job: id }) })}
    >
      {/* Запрос в поле при переключении вида остаётся. */}
      <ModeTabs modes={TG_MODES} icons={MODE_ICONS} value={mode} onChange={setMode} compact />

      <Card className="animate-fade-up">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <div className="flex gap-3 max-md:flex-col">
            <div className="relative flex-1">
              {info.input !== 'text' ? (
                <UserRound size={18} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-mint/70" />
              ) : (
                <Send size={17} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-mint/70" />
              )}
              <Input
                autoFocus
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={info.input === 'user' ? '1143789744 · @nickname · +7 916 123-45-67' : info.input === 'name' ? t('Иван Петров') : FULLTEXT_EXAMPLE}
                className="h-12 pl-10 font-mono text-base"
                disabled={disabled}
              />
            </div>
            <Button type="submit" variant="primary" className="h-12 px-6" disabled={disabled || !value.trim() || start.isPending || (info.input === 'user' && !who) || !!badName || !!ft?.errors.length}>
              {start.isPending ? <Spinner className="border-mint-ink/30 border-t-mint-ink" /> : t('Искать')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-sm text-dim">
            <span>{t(info.hint)}</span>
            {info.input === 'text' && (
              <span>
                {t('Пример:')}{' '}
                <button
                  type="button"
                  onClick={() => setValue(FULLTEXT_EXAMPLE)}
                  title={t('Подставить пример в поле')}
                  className="cursor-pointer rounded border border-line-soft px-1.5 font-mono text-xs text-mint hover:border-mint/50"
                >
                  {FULLTEXT_EXAMPLE}
                </button>
              </span>
            )}
            {info.input === 'user' && value.trim() && (
              who ? (
                <Tag>{who.kind === 'tgid' ? 'Telegram ID' : who.kind === 'nik' ? <><AtSign size={11} />{t('ник → ID')}</> : t('телефон → ID')}</Tag>
              ) : (
                <Tag tone="warn">{isTgGroupId(value) ? t(TG_GROUP_ID_PROBLEM) : t('нужен Telegram ID, @ник или телефон')}</Tag>
              )
            )}
            {badName && <Tag tone="warn">{t(badName)}</Tag>}
            {start.error && <Tag tone="danger">{errorText(start.error)}</Tag>}
          </div>
          {ft && (
            <div className="space-y-1.5 rounded-lg border border-line-soft bg-bg-soft px-3 py-2">
              {ft.explain && (
                <div className="text-sm">
                  <span className="font-mono text-[11px] uppercase tracking-wider text-mute">{t('Поиск поймёт так:')} </span>
                  <span className="font-mono text-mint">{explainText(ft.explain)}</span>
                </div>
              )}
              {ft.errors.map((e) => <div key={e} className="text-sm text-danger">✕ {tx(e)}</div>)}
              {ft.warnings.map((w) => <div key={w} className="text-sm text-warn">⚠ {tx(w)}</div>)}
            </div>
          )}
        </form>
      </Card>

      {jobId || start.isPending ? (
        <TgJobView job={job.data} loading={job.isLoading || !jobId} error={job.error ? errorText(job.error) : null} onRun={onRun} />
      ) : (
        <Empty>
          {info.input === 'name'
            ? t('Поиск идёт по базе комментариев, а если администратор добавил токены FunStat — и в FunStat; найденные в обоих источниках сводятся по Telegram ID.')
            : t('Пользователя можно указать по ID, @нику или телефону — ник и телефон сервер переведёт в Telegram ID так же, как это делает бот.')}
        </Empty>
      )}
    </SearchLayout>
  );
}

// Пример запроса к русскоязычным сообщениям — не переводится.
const FULLTEXT_EXAMPLE = 'орлан краснополь or "беспилотник над городом" -продам'; // i18n-ignore

/** «В FunStat сообщений …, групп …» под итогом поиска. Без доступа и без токенов FunStat строки нет. */
function FunstatLine({ tgid }: { tgid: string }) {
  const me = trpc.auth.me.useQuery();
  const counts = trpc.funstat.userCounts.useQuery({ tgid }, {
    enabled: !!me.data?.access.active,
    staleTime: 60 * 60_000,
    retry: false,
    // FunStat отвечает не сразу (повторы после отказа — до десяти секунд): прочие запросы страницы его не ждут.
    trpc: { context: { alone: true } },
  });
  if (counts.isLoading) return <div className="mt-1 text-mute">{t('FunStat: запрос…')}</div>;
  if (counts.error) return <div className="mt-1 text-mute">FunStat: {errorText(counts.error)}</div>;
  if (!counts.data) return null;
  const { messages, groups } = counts.data;
  return (
    <div className="mt-1">
      {t('В FunStat сообщений {messages}, групп {groups}', { messages: messages.toLocaleString(locale()), groups: groups.toLocaleString(locale()) })}
    </div>
  );
}

/** Итог источника в поиске по имени: сколько нашёл или почему не ответил. */
function NameSource({ label, source }: { label: string; source: TgNamesSource }) {
  if (source.error) return <span className="text-warn">{label}: {/^FUNSTAT_/.test(source.error) ? codeText(source.error) : tx(source.error)}</span>;
  return <span>{label}: {source.found.toLocaleString(locale())}{source.truncated && t(' (не все)')}</span>;
}

/** Результат поиска; memo — набор текста в поле поиска его не перерисовывает. */
const TgJobView = memo(function TgJobView({ job, loading, error, onRun }: { job: Job | undefined; loading: boolean; error?: string | null; onRun: (m: TgModeId, v: string) => void }) {
  const [posts, setPosts] = useState<Map<string, PendingPost>>(new Map());
  const [users, setUsers] = useState<Map<string, string>>(new Map());
  const [dialog, setDialog] = useState(false);
  const [pdfOpen, setPdfOpen] = useState(false);
  const access = trpc.auth.me.useQuery().data?.access.active;
  const pindex = usePindexSearch(job?.id ?? '', job?.state === 'done' && job.kind === 'comments');
  useEffect(() => {
    setPosts(new Map());
    setUsers(new Map());
  }, [job?.id]);
  // Подсветка слов полнотекстового запроса — считается один раз на запрос.
  const highlight = useMemo(
    () => (job && findTgMode(job.kind)?.input === 'text' ? fulltextHighlight(job.query) : undefined),
    [job?.kind, job?.query], // eslint-disable-line react-hooks/exhaustive-deps
  );

  if (job?.state === 'choose') {
    return (
      <Card title={t('Ник принадлежит нескольким пользователям')}>
        <p className="mb-3 text-sm text-dim">{t('Выберите Telegram ID для запроса «{query}»:', { query: job.query })}</p>
        <div className="flex flex-wrap gap-2">
          {job.candidates?.map((id) => (
            <Button key={id} onClick={() => onRun(job.kind as TgModeId, id)}>{id}</Button>
          ))}
        </div>
      </Card>
    );
  }
  const status = <JobStatus job={job} loading={loading} error={error} />;
  if (!job || job.state !== 'done') return status;

  const mode = findTgMode(job.kind)!;
  const res = (job.result as { job?: Record<string, unknown> } | null)?.job ?? {};

  // Отмеченные сообщения переносятся в досье как посты: в «Реакциях» — реакции персоны,
  // в «Ответах пользователю» и полнотекстовом поиске — чужие сообщения с указанием автора.
  const toggleComment = (c: TgComment, groups: TgGroup[], author?: TgUser) => {
    const k = ckey(c);
    const post = commentToPost(c, groups.find((g) => g.grp_id === c.grp_id), { reaction: job.kind === 'likes', author });
    setPosts((prev) => {
      const next = new Map(prev);
      if (next.has(k)) next.delete(k);
      else next.set(k, post);
      return next;
    });
  };
  const pickUser = (id: string, label: string) => {
    const next = new Map(users);
    if (next.has(id)) next.delete(id);
    else next.set(id, label);
    setUsers(next);
  };

  // В досье: найденный Telegram ID пользователя (если запрос был по нему) + отмеченные ID + посты.
  const values: PendingValue[] = [
    ...(job.params.tgid ? [{ key: 'tgids', label: 'Telegram ID', value: job.params.tgid }] : []),
    ...[...users.keys()].map((id) => ({ key: 'tgids', label: 'Telegram ID', value: id })),
  ];

  /** Меню «⋯»: дополнительные действия над результатом. */
  const actions: MenuItem[] = [];
  let body;
  /** Строка под итогом. */
  let note = job.kind === 'comments' && job.params.tgid ? <FunstatLine tgid={job.params.tgid} /> : undefined;
  let summary = '';
  /** Сообщений (в поиске по имени — пользователей) в результате — для окна PDF; у активности их нет. */
  let total: number | null = null;
  if (mode.result === 'comments') {
    const comments = (res.comments as TgComment[] | undefined) ?? [];
    total = comments.length;
    summary = tn(comments.length, '{n} сообщение|{n} сообщения|{n} сообщений') + (res.truncated ? t(' (не все)') : '')
      + ' · ' + tn(new Set(comments.map((c) => c.grp_id)).size, '{n} группа|{n} группы|{n} групп');
    const period = commentsPeriod(comments);
    if (period) {
      const [from, to] = period.map((iso) => fmtUtc(iso).split(' ')[0]!) as [string, string];
      summary += ` · ${from === to ? from : t('с {from} по {to}', { from, to })}`;
    }
    if (pindex.state && comments.length) {
      const why = !access ? t('нет доступа') : pindex.state.busy ? t('идёт расчёт') : !pindex.state.available ? t('нет воркера') : undefined;
      actions.push({ label: pindex.data ? t('Пересчитать PIndex') : t('Рассчитать PIndex'), icon: Gauge, hint: why, disabled: !!why, onSelect: pindex.start });
    }
    body = <CommentList key={job.id} pindex={pindex.data} comments={comments} groups={(res.groups as TgGroup[] | undefined) ?? []} selected={new Set(posts.keys())} onToggle={(c) => toggleComment(c, (res.groups as TgGroup[]) ?? [])} />;
  } else if (mode.result === 'multi') {
    const list = (res.users as TgUserMsgs[] | undefined) ?? [];
    const msgs = list.reduce((s, u) => s + (u.comments?.length ?? 0), 0);
    total = msgs;
    if (job.kind === 'likes') {
      // Реакции: карточки — авторы сообщений, на которые реагировал пользователь.
      const n = list.reduce((s, u) => s + (u.comments ?? []).reduce((k, c) => k + (c.likes?.length ?? 0), 0), 0);
      summary = [
        tn(n, '{n} реакция|{n} реакции|{n} реакций'),
        tn(msgs, '{n} сообщение|{n} сообщения|{n} сообщений'),
        tn(list.length, '{n} автор|{n} автора|{n} авторов'),
      ].join(' · ');
    } else {
      summary = `${tn(list.length, '{n} пользователь|{n} пользователя|{n} пользователей')}, ${tn(msgs, '{n} сообщение|{n} сообщения|{n} сообщений')}`;
    }
    body = (
      <>
      {job.kind === 'likes' && list.length > 0 && (
        <p className="font-mono text-xs text-dim">{t('Сообщения, на которые пользователь поставил реакции, — по авторам сообщений.')}</p>
      )}
      <MultiUserList
        key={job.id}
        users={list}
        selected={new Set(posts.keys())}
        onToggle={toggleComment}
        onUserComments={(id) => onRun('comments', id)}
        picked={new Set(users.keys())}
        onPickUser={pickUser}
        highlight={highlight}
      />
      </>
    );
  } else if (mode.result === 'users') {
    const found = (res as Partial<TgNamesResult['job']>).users ?? [];
    const { base, funstat } = (res as Partial<TgNamesResult['job']>).sources ?? {};
    total = found.length;
    summary = tn(found.length, '{n} пользователь|{n} пользователя|{n} пользователей') + (base?.truncated || funstat?.truncated ? t(' (не все)') : '');
    note = (
      <div className="mt-1 flex flex-wrap gap-x-3">
        {base && <NameSource label={t('База')} source={base} />}
        {funstat && <NameSource label="FunStat" source={funstat} />}
      </div>
    );
    body = <NamedUserList key={job.id} users={found} picked={new Set(users.keys())} onPickUser={pickUser} onUserComments={(id) => onRun('comments', id)} />;
  } else if (mode.result === 'month') {
    summary = t('активность по месяцам');
    body = <MonthActivity years={(res.years as TgMonthActivity | undefined) ?? {}} />;
  } else {
    summary = t('активность по часам');
    body = <WeekActivity years={(res.years as TgWeekActivity | undefined) ?? {}} />;
  }

  return (
    <>
      {job.params.tgid && (
        <div className="font-mono text-xs text-dim">
          {t('Пользователь:')} <span className="text-mint">ID {job.params.tgid}</span>
          {job.params.via && job.params.via !== 'id' && <> · {t('найден по {via}', { via: tx(job.params.via) })}</>}
        </div>
      )}
      <ResultBar
        summary={summary}
        note={note}
        selected={posts.size + users.size}
        onAdd={() => setDialog(true)}
        // Отслеживается пользователь, по которому шёл поиск; у полнотекстового и поиска по имени его нет.
        lead={job.params.tgid ? <TrackButton tgid={job.params.tgid} /> : undefined}
        extra={
          <>
            <Button size="sm" onClick={() => setPdfOpen(true)} title={t('Отчёт по результату поиска в PDF')}>
              <FileText size={15} /> PDF
            </Button>
            <ActionsMenu items={actions} onOpen={pindex.refresh} />
          </>
        }
      />
      <TgPdfDialog jobId={job.id} total={total} unit={mode.result === 'users' ? 'users' : 'messages'} selected={mode.result === 'users' ? [...users.keys()] : [...posts.keys()]} open={pdfOpen} onOpenChange={setPdfOpen} />
      {pindex.job && <PindexProgress job={pindex.job} cancelling={pindex.cancelling} onCancel={() => pindex.cancel(pindex.job!.id)} />}
      {body}
      <AddToDossierDialog
        open={dialog}
        onOpenChange={setDialog}
        values={values}
        posts={[...posts.values()]}
        search={{ id: job.id, section: 'tg', kind: job.kind, query: job.query, deep: false, summary }}
      />
    </>
  );
});
