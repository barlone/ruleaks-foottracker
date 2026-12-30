import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { Check, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, CornerDownRight, ExternalLink, MessagesSquare, Search as SearchIcon, User, X } from 'lucide-react';
import { Link } from '@tanstack/react-router';
import { WEEK_DAYS, highlightParts, type FtHighlight, type SearchPindex, type TgComment, type TgGroup, type TgMonthActivity, type TgNamedUser, type TgUser, type TgUserMsgs, type TgWeekActivity } from '@ft/shared';
import { Card, CopyButton, Empty, Segmented, Tag } from '../../components/ui.tsx';
import { fmtUtc } from '../../lib/format.ts';
import { t } from '../../lib/i18n.ts';
import { PindexBadge, PindexPanel } from './PindexPanel.tsx';
import { pindexMark, type PindexMark } from './pindexFilter.ts';
import { ckey, foldText, newestFirst } from './tgPosts.ts';

// Отрисовка ответов /tgcmnts/v1/*: комментарии одного пользователя, многих, счётчики активности.

/** Текст сообщения; слова, по которым нашёл полнотекстовый поиск, — на тёмно-жёлтом фоне. */
function MessageText({ text, highlight }: { text: string; highlight?: FtHighlight }) {
  if (!highlight) return <>{text}</>;
  return (
    <>
      {highlightParts(text, highlight).map((p, i) =>
        p.hit ? <mark key={i} className="rounded-sm bg-warn/40 px-0.5 text-text">{p.text}</mark> : p.text,
      )}
    </>
  );
}

/** Сообщений на страницу в результатах поиска по Telegram. */
const TG_PAGE_SIZE = 300;

/**
 * Номер страницы для списка: при смене списка (новый поиск, другой фильтр) — снова первая;
 * при переходе — прокрутка к началу списка (anchor).
 */
function usePaging(total: number, resetKey: unknown) {
  const [page, setPage] = useState(0);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => setPage(0), [resetKey]);
  const pages = Math.max(1, Math.ceil(total / TG_PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const go = (p: number) => {
    setPage(p);
    anchor.current?.scrollIntoView({ block: 'start' });
  };
  return { page: current, pages, go, anchor, from: current * TG_PAGE_SIZE, to: Math.min(total, (current + 1) * TG_PAGE_SIZE) };
}

/** Переход на страницу по номеру: Enter; номер больше последнего — последняя страница. */
function GoToPage({ pages, go }: { pages: number; go: (p: number) => void }) {
  const [draft, setDraft] = useState('');
  return (
    <form
      className="ml-2 flex items-center gap-1.5 font-mono text-[11px] text-mute"
      onSubmit={(e) => {
        e.preventDefault();
        const n = Number(draft);
        if (!n) return;
        setDraft('');
        go(Math.min(n, pages) - 1);
      }}
    >
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value.replace(/\D/g, '').slice(0, 6))}
        inputMode="numeric"
        placeholder={t('стр.')}
        title={t('Номер страницы — Enter для перехода')}
        aria-label={t('Номер страницы — Enter для перехода')}
        className="h-7 w-14 rounded-md border border-line bg-bg-soft px-1.5 text-center text-xs text-text outline-none placeholder:text-mute focus:border-mint/70"
      />
      <span>{t('из {n}', { n: pages })}</span>
    </form>
  );
}

/** Переключатель страниц: « ‹ 1 2 … 7 › », переход по номеру и «301–600 из 1234» — у правого края. left — слева в той же панели (фильтр);
 * с ним панель видна и при одной странице. */
function Pager({ left, ...paging }: PagerProps & { left?: ReactNode }) {
  if (paging.pages <= 1 && !left) return null;
  return (
    <nav className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-line-soft bg-panel px-2 py-1.5">
      {left}
      {paging.pages > 1 && <PageButtons {...paging} />}
    </nav>
  );
}

interface PagerProps { page: number; pages: number; total: number; from: number; to: number; go: (p: number) => void }

function PageButtons({ page, pages, total, from, to, go }: PagerProps) {
  // Номера: первая, последняя и соседние с текущей; пропуски — «…».
  const nums = [...new Set([0, page - 1, page, page + 1, pages - 1])].filter((p) => p >= 0 && p < pages).sort((a, b) => a - b);
  // У стрелок есть title, у номеров нет: текущей страницей подсвечивается только номер.
  const btn = (p: number, label: React.ReactNode, title?: string) => (
    <button
      type="button"
      disabled={p === page || p < 0 || p >= pages}
      onClick={() => go(p)}
      title={title}
      className={clsx(
        'grid h-7 min-w-7 cursor-pointer place-items-center rounded-md px-1.5 font-mono text-xs transition disabled:cursor-default',
        p === page && !title ? 'bg-mint font-bold text-mint-ink' : 'text-dim hover:bg-mint/10 hover:text-mint disabled:opacity-30 disabled:hover:bg-transparent',
      )}
    >
      {label}
    </button>
  );
  return (
    <div className="ml-auto flex flex-wrap items-center gap-1">
      {btn(0, <ChevronsLeft size={14} />, t('Первая страница'))}
      {btn(page - 1, <ChevronLeft size={14} />, t('Предыдущая страница'))}
      {nums.map((p, i) => (
        <span key={p} className="flex items-center gap-1">
          {i > 0 && p - nums[i - 1]! > 1 && <span className="px-0.5 font-mono text-xs text-mute">…</span>}
          {btn(p, p + 1)}
        </span>
      ))}
      {btn(page + 1, <ChevronRight size={14} />, t('Следующая страница'))}
      {btn(pages - 1, <ChevronsRight size={14} />, t('Последняя страница'))}
      <GoToPage pages={pages} go={go} />
      <span className="ml-2 font-mono text-[11px] text-mute">{t('{from}–{to} из {total}', { from: from + 1, to, total })}</span>
    </div>
  );
}

/** Фильтр комментариев по строке в тексте; found — сколько подошло (null — фильтра нет). */
function TextFilter({ value, onChange, found }: { value: string; onChange: (v: string) => void; found: number | null }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <div className="relative w-full max-w-sm">
        <SearchIcon size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-mute" />
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && onChange('')}
          maxLength={200}
          placeholder={t('Фильтр по тексту комментария')}
          aria-label={t('Фильтр по тексту комментария')}
          className="h-7 w-full rounded-md border border-line bg-bg-soft pl-7 pr-7 text-xs text-text outline-none placeholder:text-mute focus:border-mint/70"
        />
        {value && (
          <button type="button" onClick={() => onChange('')} title={t('Сбросить фильтр')} aria-label={t('Сбросить фильтр')} className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer text-mute hover:text-mint">
            <X size={13} />
          </button>
        )}
      </div>
      {found !== null && <span className="shrink-0 font-mono text-[11px] text-mint">{t('найдено: {n}', { n: found })}</span>}
    </div>
  );
}

export function CommentList({
  comments, groups, selected, onToggle, highlight, paginate = true, pindex,
}: {
  comments: TgComment[];
  groups: TgGroup[];
  selected: Set<string>;
  onToggle: (c: TgComment) => void;
  /** Полнотекстовый поиск: что подсвечивать. */
  highlight?: FtHighlight;
  /** Свои страницы по TG_PAGE_SIZE и порядок от свежих к старым; в многопользовательском списке страницы общие (MultiUserList). */
  paginate?: boolean;
  /** Рассчитанный PIndex: над списком — панель с фильтром по оценкам, у комментариев — их оценки. */
  pindex?: SearchPindex | null;
}) {
  const byId = useMemo(() => new Map(groups.map((g) => [g.grp_id, g])), [groups]);
  const [picked, setGroup] = useState<number | null>(null);
  const counts = useMemo(() => {
    const m = new Map<number, number>();
    for (const c of comments) m.set(c.grp_id, (m.get(c.grp_id) ?? 0) + 1);
    return m;
  }, [comments]);
  // Комментарии сменились (другая страница многопользовательского списка), и выбранной группы среди них нет — показываются все.
  const group = picked !== null && counts.has(picked) ? picked : null;
  const sorted = useMemo(() => (paginate ? newestFirst(comments) : comments), [comments, paginate]);
  const [query, setQuery] = useState('');
  // Отложенное значение: набор в поле не ждёт перерисовки сотен сообщений.
  const needle = foldText(useDeferredValue(query)).trim();
  const [marks, setMarks] = useState<Set<PindexMark>>(new Set());
  const byMark = pindex && marks.size ? pindex : null;
  const filtered = useMemo(
    () => (group || needle || byMark
      ? sorted.filter((c) => (!group || c.grp_id === group) && (!needle || foldText(c.text).includes(needle)) && (!byMark || marks.has(pindexMark(byMark, c))))
      : sorted),
    [sorted, group, needle, byMark, marks],
  );
  const paging = usePaging(paginate ? filtered.length : 0, `${group}:${needle}:${byMark ? [...marks].join() : ''}:${comments.length}:${comments[0]?.msg_id ?? ''}`);
  const shown = paginate ? filtered.slice(paging.from, paging.to) : filtered;

  if (!comments.length) return <Empty>{t('Комментариев не найдено')}</Empty>;
  return (
    <div ref={paging.anchor} className="scroll-mt-16 space-y-3">
      {pindex && <PindexPanel pindex={pindex} comments={comments} picked={marks} onChange={setMarks} />}
      <div className="flex flex-wrap gap-1.5">
        <button onClick={() => setGroup(null)} className={clsx('cursor-pointer rounded-md px-2 py-1 font-mono text-xs', !group ? 'bg-mint/15 text-mint' : 'text-dim hover:text-mint')}>
          {t('все')} · {comments.length}
        </button>
        {[...counts].map(([gid, n]) => (
          <button key={gid} onClick={() => setGroup(gid)} className={clsx('cursor-pointer rounded-md px-2 py-1 font-mono text-xs', group === gid ? 'bg-mint/15 text-mint' : 'text-dim hover:text-mint')}>
            {byId.get(gid)?.name ?? gid} · {n}
          </button>
        ))}
      </div>
      {paginate && <Pager {...paging} total={filtered.length} left={<TextFilter value={query} onChange={setQuery} found={needle || byMark ? filtered.length : null} />} />}
      {!shown.length && <Empty>{byMark ? t('Под выбранные фильтры не подошёл ни один комментарий') : t('Комментариев с таким текстом нет')}</Empty>}
      {shown.map((c) => {
        const g = byId.get(c.grp_id);
        const on = selected.has(ckey(c));
        const mark = pindex ? pindexMark(pindex, c) : null;
        return (
          <article key={ckey(c)} className={clsx('group flex gap-3 rounded-xl border p-3 transition', on ? 'border-mint/50 bg-mint/5' : 'border-line-soft hover:border-line')}>
            <button
              onClick={() => onToggle(c)}
              title={t('Отметить для досье')}
              className={clsx('mt-0.5 grid size-4 shrink-0 cursor-pointer place-items-center rounded border', on ? 'border-mint bg-mint text-mint-ink' : 'border-line')}
            >
              {on && <Check size={11} strokeWidth={3} />}
            </button>
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-mute">
                <Tag tone="info">{g?.name ?? t('группа {id}', { id: c.grp_id })}</Tag>
                {mark !== null && <PindexBadge mark={mark} />}
                <span>
                  {fmtUtc(c.dt)} <span className="text-mute/70">(UTC)</span>
                </span>
                <a href={c.url} target="_blank" rel="noreferrer noopener" className="ml-auto inline-flex items-center gap-1 hover:text-mint">
                  #{c.msg_id} <ExternalLink size={11} />
                </a>
              </div>
              {c.r2text && (
                <div className="mb-1 flex gap-1.5 border-l-2 border-line pl-2 text-xs text-mute">
                  <CornerDownRight size={12} className="mt-0.5 shrink-0" /> <span className="line-clamp-2">{c.r2text}</span>
                </div>
              )}
              <div className="whitespace-pre-wrap text-sm"><MessageText text={c.text} highlight={highlight} /></div>
              {/* Реакции — под сообщением, как в отчёте бота (template_tglikes.html): эмодзи вдвое крупнее текста
                  сообщения и время реакции (UTC). */}
              {!!c.likes?.length && (
                <div className="mt-3 border-t border-dashed border-line pt-2.5">
                  <div className="mb-1.5 font-mono text-[11px] text-mute">{t('Реакции ({n}):', { n: c.likes.length })}</div>
                  <div className="flex flex-wrap gap-2">
                    {c.likes.map((l, i) => (
                      <span key={i} className="inline-flex items-center gap-2 rounded-lg border border-line-soft bg-bg-soft px-2.5 py-0.5">
                        {/* Глиф эмодзи стоит на базовой линии — приподнимаем, чтобы был по центру рядом со временем. */}
                        <span className="-translate-y-[0.06em] text-[1.75rem] leading-none">{l.emoji}</span>
                        {l.at && (
                          <span className="whitespace-nowrap font-mono text-xs text-dim">
                            {fmtUtc(l.at)} <span className="text-mute">(UTC)</span>
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </article>
        );
      })}
      {paginate && <Pager {...paging} total={filtered.length} />}
    </div>
  );
}

export function MultiUserList({
  users, selected, onToggle, onUserComments, picked, onPickUser, highlight,
}: {
  highlight?: FtHighlight;
  users: TgUserMsgs[];
  selected: Set<string>;
  onToggle: (c: TgComment, groups: TgGroup[], user: TgUser | undefined) => void;
  onUserComments: (tgid: string) => void;
  picked: Set<string>;
  onPickUser: (tgid: string, label: string) => void;
}) {
  // Страница — ровно TG_PAGE_SIZE сообщений подряд; автор, чьи сообщения не уместились, продолжается на следующей.
  const [query, setQuery] = useState('');
  const needle = foldText(useDeferredValue(query)).trim();
  // Авторы, у которых ничего не подошло, выпадают сами: страница собирается только из непустых.
  const filtered = useMemo(
    () => (needle ? users.map((u) => ({ ...u, comments: (u.comments ?? []).filter((c) => foldText(c.text).includes(needle)) })) : users),
    [users, needle],
  );
  const total = useMemo(() => filtered.reduce((s, u) => s + (u.comments?.length ?? 0), 0), [filtered]);
  const paging = usePaging(total, filtered);
  const pageUsers = useMemo(() => {
    const out: TgUserMsgs[] = [];
    let pos = 0;
    for (const u of filtered) {
      const list = u.comments ?? [];
      const a = Math.max(paging.from - pos, 0);
      const b = Math.min(paging.to - pos, list.length);
      if (b > a) out.push({ ...u, comments: list.slice(a, b) });
      pos += list.length;
      if (pos >= paging.to) break;
    }
    return out;
  }, [filtered, paging.from, paging.to]);
  if (!users.length) return <Empty>{t('Ничего не найдено')}</Empty>;
  return (
    <div ref={paging.anchor} className="scroll-mt-16 space-y-4">
      <Pager {...paging} total={total} left={<TextFilter value={query} onChange={setQuery} found={needle ? total : null} />} />
      {needle && !total && <Empty>{t('Комментариев с таким текстом нет')}</Empty>}
      {pageUsers.map((u, i) => {
        const id = String(u.user?.id ?? '');
        const name = u.user?.names?.[0];
        const nik = u.user?.niks?.[0];
        return (
          <Card
            key={id || i}
            title={<><User size={13} /> {name ?? (nik ? `@${nik}` : id)}</>}
            actions={
              <>
                <Tag tone="dim">ID {id}</Tag>
                {nik && <Tag tone="dim">@{nik}</Tag>}
                <button
                  onClick={() => onPickUser(id, name ?? nik ?? id)}
                  title={t('Отметить Telegram ID для досье')}
                  className={clsx('grid size-6 cursor-pointer place-items-center rounded border', picked.has(id) ? 'border-mint bg-mint text-mint-ink' : 'border-line text-mute hover:text-mint')}
                >
                  <Check size={12} />
                </button>
                <button onClick={() => onUserComments(id)} title={t('Все комментарии пользователя')} className="cursor-pointer text-mute hover:text-mint">
                  <MessagesSquare size={15} />
                </button>
                <Link to="/search" search={{ kind: 'tgid', q: id }} title={t('Поиск по атрибутам')} className="text-mute hover:text-mint">
                  <SearchIcon size={15} />
                </Link>
              </>
            }
          >
            <CommentList
              comments={u.comments ?? []}
              groups={u.groups ?? []}
              selected={selected}
              onToggle={(c) => onToggle(c, u.groups ?? [], u.user)}
              highlight={highlight}
              paginate={false}
            />
          </Card>
        );
      })}
      <Pager {...paging} total={total} />
    </div>
  );
}

/** Пользователи, найденные по отображаемому имени: база шлюза и FunStat. */
export function NamedUserList({ users, picked, onPickUser, onUserComments }: {
  users: TgNamedUser[];
  picked: Set<string>;
  onPickUser: (tgid: string, label: string) => void;
  onUserComments: (tgid: string) => void;
}) {
  const paging = usePaging(users.length, users);
  if (!users.length) return <Empty>{t('Пользователей с таким именем не найдено')}</Empty>;
  return (
    <div ref={paging.anchor} className="scroll-mt-16 space-y-3">
      <Pager {...paging} total={users.length} />
      <div className="divide-y divide-line-soft rounded-xl border border-line-soft">
        {users.slice(paging.from, paging.to).map((u) => {
          const on = picked.has(u.id);
          return (
            <div key={u.id} className={clsx('flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 transition', on ? 'bg-mint/5' : 'hover:bg-mint/[0.03]')}>
              <button
                type="button"
                onClick={() => onPickUser(u.id, u.names[0] ?? u.id)}
                title={t('Отметить Telegram ID для досье')}
                aria-pressed={on}
                className={clsx('grid size-4 shrink-0 cursor-pointer place-items-center rounded border', on ? 'border-mint bg-mint text-mint-ink' : 'border-line')}
              >
                {on && <Check size={11} strokeWidth={3} />}
              </button>
              <span className="min-w-40 flex-1 break-words text-sm font-semibold">{u.names.join(' / ') || t('без имени')}</span>
              {u.bot && <Tag tone="warn">{t('бот')}</Tag>}
              {u.nik && (
                <span className="inline-flex items-center gap-1.5">
                  <a href={`https://t.me/${u.nik}`} target="_blank" rel="noreferrer noopener" className="font-mono text-xs text-dim hover:text-mint">@{u.nik}</a>
                  <CopyButton value={`@${u.nik}`} title={t('Скопировать: {label}', { label: `@${u.nik}` })} />
                </span>
              )}
              <span className="inline-flex items-center gap-1.5">
                <span className="font-mono text-xs text-mint">ID {u.id}</span>
                <CopyButton value={u.id} title={t('Скопировать: {label}', { label: 'Telegram ID' })} />
              </span>
              {u.in.includes('base') && <Tag tone="dim">{t('База')}</Tag>}
              {u.in.includes('funstat') && <Tag tone="info">FunStat</Tag>}
              <button type="button" onClick={() => onUserComments(u.id)} title={t('Все комментарии пользователя')} className="cursor-pointer text-mute hover:text-mint">
                <MessagesSquare size={15} />
              </button>
              <Link to="/search" search={{ kind: 'tgid', q: u.id }} title={t('Поиск по атрибутам')} className="text-mute hover:text-mint">
                <SearchIcon size={15} />
              </Link>
            </div>
          );
        })}
      </div>
      <Pager {...paging} total={users.length} />
    </div>
  );
}

// Подписи — ключи перевода: t(MONTHS[i]), t(DAYS_RU[i]).
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const DAYS_RU = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

const heat = (v: number, max: number) => (max ? `rgb(var(--ft-mint-rgb) / ${0.06 + (v / max) * 0.84})` : 'transparent');

export function MonthActivity({ years }: { years: TgMonthActivity }) {
  const ys = Object.keys(years).sort();
  const max = Math.max(0, ...ys.flatMap((y) => Object.values(years[y] ?? {})));
  if (!ys.length) return <Empty>{t('Активности нет')}</Empty>;
  return (
    <Card title={t('Комментарии по месяцам')}>
      <div className="overflow-auto">
        <table className="w-full border-separate border-spacing-1 font-mono text-xs">
          <thead>
            <tr>
              <th />
              {MONTHS.map((m) => <th key={m} className="font-normal text-mute">{t(m)}</th>)}
              <th className="font-normal text-mute">{t('всего')}</th>
            </tr>
          </thead>
          <tbody>
            {ys.map((y) => {
              const row = years[y] ?? {};
              const total = Object.values(row).reduce((a, b) => a + b, 0);
              return (
                <tr key={y}>
                  <td className="pr-2 text-dim">{y}</td>
                  {MONTHS.map((_, i) => {
                    const v = row[String(i + 1)] ?? 0;
                    return (
                      <td key={i} title={`${t(MONTHS[i]!)} ${y}: ${v}`} className="h-9 min-w-10 rounded text-center" style={{ background: heat(v, max), color: v > max * 0.55 ? 'var(--color-mint-ink)' : undefined }}>
                        {v || ''}
                      </td>
                    );
                  })}
                  <td className="pl-2 text-right text-mint">{total}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function WeekActivity({ years }: { years: TgWeekActivity }) {
  const ys = Object.keys(years).sort();
  const [year, setYear] = useState<string>('all');
  const grid = useMemo(() => {
    const pick = year === 'all' ? ys : [year];
    return WEEK_DAYS.map((d) => Array.from({ length: 24 }, (_, h) => pick.reduce((sum, y) => sum + (years[y]?.[d]?.[h] ?? 0), 0)));
  }, [years, year, ys]);
  const max = Math.max(0, ...grid.flat());
  const byHour = Array.from({ length: 24 }, (_, h) => grid.reduce((s, row) => s + row[h]!, 0));
  // Самое тихое окно из 6 часов подряд (с переходом через полночь) — оценка времени сна.
  const quiet = byHour
    .map((_, start) => ({ start, sum: Array.from({ length: 6 }, (_, k) => byHour[(start + k) % 24]!).reduce((a, b) => a + b, 0) }))
    .reduce((best, w) => (w.sum < best.sum ? w : best)).start;
  if (!ys.length) return <Empty>{t('Активности нет')}</Empty>;
  return (
    <Card
      title={t('Активность по дням недели и часам')}
      actions={<Segmented value={year} onChange={setYear} options={[{ value: 'all', label: t('все') }, ...ys.map((y) => ({ value: y, label: y }))]} />}
    >
      <div className="overflow-auto">
        <table className="border-separate border-spacing-[3px] font-mono text-[10px]">
          <thead>
            <tr>
              <th />
              {Array.from({ length: 24 }, (_, h) => <th key={h} className="w-7 font-normal text-mute">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {grid.map((row, di) => (
              <tr key={di}>
                <td className="pr-2 text-dim">{t(DAYS_RU[di]!)}</td>
                {row.map((v, h) => (
                  <td key={h} title={`${t(DAYS_RU[di]!)} ${h}:00 — ${v}`} className="size-7 rounded-sm" style={{ background: heat(v, max) }} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-3 font-mono text-[11px] text-mute">
        {t('Самые тихие часы: {from}:00–{to}:00. Ночной провал подсказывает часовой пояс и режим сна пользователя.', { from: quiet, to: (quiet + 6) % 24 })}
      </p>
    </Card>
  );
}
