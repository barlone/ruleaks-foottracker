import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import clsx from 'clsx';
import { ExternalLink, FolderPlus, Info, Lock, Phone, Search, User, Users, UsersRound } from 'lucide-react';
import { parseVkGroupRef, vkGroupUrl, vkPeopleProblem, vkPersonBdate, vkPersonName, vkPersonUrl, VK_PEOPLE_PAGE, type VkGroupInfo, type VkPeople, type VkPerson } from '@ft/shared';
import { Button, Card, Empty, Field, Input, Segmented, Spinner, Tag } from '../../components/ui.tsx';
import { errorText } from '../../lib/errors.ts';
import { locale, t } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';
import { AddPagesDialog, type PendingPage } from './AddPagesDialog.tsx';
import { SearchLayout } from './common.tsx';

// «Поиск по VK»: люди ВКонтакте по имени с уточнением датой рождения и родным городом (users.search) — вкладка
// поиска людей настольного d.s.Stalker. Запрос делает сервер токеном из пула; аватары идут через сервер
// (/geo/vk-photo). Ничего не хранится: результат живёт, пока открыта страница.
//
// Вторая вкладка (?tab=members) — участники группы: тот же поиск, но среди участников сообщества (users.search с
// group_id); имя там необязательно. Поля имени, даты и города у вкладок общие, результат у каждой свой.

const VK_TABS = [
  { id: 'people', label: 'Люди', icon: Users },
  { id: 'members', label: 'Участники группы', icon: UsersRound },
] as const;

/** Сколько строк показывается сразу: каждая — картинка через сервер. */
const PAGE = 100;

type Sort = 'vk' | 'bdate' | 'name';

/** Часть даты из поля: пусто — не задана, не число — NaN (его отвергнет vkPeopleProblem). */
const numOf = (s: string): number | null => (s.trim() ? (/^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN) : null);

/** Порядок «по дате рождения»: год, месяц, день; без года — после всех с годом, без даты — в конце. */
const bdateKey = (p: VkPerson) => (p.byear ?? 9998) * 10_000 + (p.bmonth ?? 99) * 100 + (p.bday ?? 99) + (p.bday === null && p.byear === null ? 10_000 : 0);

export function VkSearchPage() {
  const params = useSearch({ from: '/search/vk' });
  const navigate = useNavigate({ from: '/search/vk' });
  const tab: 'people' | 'members' = params.tab === 'members' ? 'members' : 'people';
  const members = tab === 'members';
  const me = trpc.auth.me.useQuery();
  const [group, setGroup] = useState('');
  const config = trpc.vk.config.useQuery(undefined, { staleTime: 60_000 });
  const [q, setQ] = useState('');
  const [day, setDay] = useState('');
  const [month, setMonth] = useState('');
  const [year, setYear] = useState('');
  const [city, setCity] = useState('');
  /** Запрос, на который получен показанный ответ, — для примечания источника в досье. */
  const [asked, setAsked] = useState('');
  const [askedMembers, setAskedMembers] = useState('');
  const people = trpc.vk.people.useMutation();
  const inGroup = trpc.vk.members.useMutation();
  const search = members ? inGroup : people;

  const query = { q, day: numOf(day), month: numOf(month), year: numOf(year), city: city.trim() || null };
  const groupBad = members && !!group.trim() && !parseVkGroupRef(group);
  const fieldsProblem = vkPeopleProblem(query, new Date(), members);
  const problem = members && !group.trim() ? t('Укажите группу')
    : groupBad ? t('Не похоже на группу VK: нужна ссылка, короткое имя или номер')
    : fieldsProblem && t(fieldsProblem);
  const active = !!me.data?.access.active;

  if (config.isSuccess && !config.data) {
    return (
      <div className="pt-2.5 pb-6 pl-6 pr-[30px]">
        <Empty>{t('Раздел недоступен: у сервера нет действующих токенов API VK.')}</Empty>
      </div>
    );
  }

  return (
    <SearchLayout
      title={t('Поиск по VK')}
      subtitle={members ? t('Участники сообщества ВКонтакте — по имени, дате рождения и родному городу.') : t('Люди ВКонтакте по имени — с уточнением датой рождения и родным городом.')}
      history={
        <Card title={<><Info size={13} /> {t('Как это работает')}</>}>
          <ul className="space-y-2 text-sm text-dim">
            <li>{t('Ищет сам ВКонтакте — по анкетам, как поиск людей на сайте. Запрос идёт с сервера, VK не видит ваш адрес.')}</li>
            <li>{t('Дату рождения можно задать частично: только год или только день и месяц.')}</li>
            <li>{t('Город — «родной город» анкеты, текстом. Его заполняют не все, поэтому с ним находится меньше.')}</li>
            {members && <li>{t('Группа — ссылка на неё, короткое имя или номер. Имя можно не задавать: тогда отбор идёт только по уточнениям.')}</li>}
            {members && <li>{t('Участники закрытых групп недоступны.')}</li>}
            <li>{t('VK отдаёт не больше {n} человек на запрос — сужайте его уточнениями.', { n: VK_PEOPLE_PAGE })}</li>
            <li>{t('Результаты не сохраняются: нужные страницы добавьте в досье.')}</li>
          </ul>
        </Card>
      }
    >
      <nav className="flex gap-1 border-b border-line">
        {VK_TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => void navigate({ search: { tab: id === 'members' ? 'members' : undefined } })}
            className={clsx(
              '-mb-px flex cursor-pointer items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-semibold transition',
              tab === id ? 'border-mint text-mint' : 'border-transparent text-dim hover:text-text',
            )}
          >
            <Icon size={15} /> {t(label)}
          </button>
        ))}
      </nav>

      <Card className="animate-fade-up">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (problem || !active || search.isPending) return;
            const text = [q.trim(), vkPersonBdate({ bday: query.day, bmonth: query.month, byear: query.year }), query.city].filter(Boolean).join(', ');
            if (members) {
              setAskedMembers(`${group.trim()}${text ? ` — ${text}` : ''}`);
              inGroup.mutate({ ...query, q: q.trim() || null, group: group.trim() });
            } else {
              setAsked(text);
              people.mutate(query);
            }
          }}
        >
          {members && (
            <Field label={t('Группа')}>
              <Input value={group} maxLength={200} onChange={(e) => setGroup(e.target.value)} placeholder="https://vk.com/…" className="h-12" />
            </Field>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-64 flex-[3]">
              <Field label={members ? t('Имя и фамилия (необязательно)') : t('Имя и фамилия')}>
                <Input autoFocus value={q} maxLength={100} onChange={(e) => setQ(e.target.value)} placeholder={t('Иван Петров')} className="h-12" />
              </Field>
            </div>
            <div className="w-20">
              <Field label={t('День')}>
                <Input value={day} inputMode="numeric" maxLength={2} onChange={(e) => setDay(e.target.value)} placeholder="1–31" className="h-12" />
              </Field>
            </div>
            <div className="w-20">
              <Field label={t('Месяц')}>
                <Input value={month} inputMode="numeric" maxLength={2} onChange={(e) => setMonth(e.target.value)} placeholder="1–12" className="h-12" />
              </Field>
            </div>
            <div className="w-24">
              <Field label={t('Год')}>
                <Input value={year} inputMode="numeric" maxLength={4} onChange={(e) => setYear(e.target.value)} placeholder="1990" className="h-12" />
              </Field>
            </div>
            <div className="min-w-48 flex-[2]">
              <Field label={t('Родной город')}>
                <Input value={city} maxLength={100} onChange={(e) => setCity(e.target.value)} placeholder={t('не задан')} className="h-12" />
              </Field>
            </div>
            <Button type="submit" variant="primary" className="h-12 px-6" disabled={!!problem || !active || search.isPending}>
              {search.isPending ? <Spinner className="border-mint-ink/30 border-t-mint-ink" /> : t('Искать')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!active && <Tag tone="warn">{t('Поиск доступен только с действующим доступом')}</Tag>}
            {(members ? group.trim() : q.trim()) && problem && <Tag tone="warn">{problem}</Tag>}
            {search.error && <Tag tone="danger">{errorText(search.error)}</Tag>}
          </div>
        </form>
      </Card>

      {!members && people.data && !people.isPending && <PeopleView key={asked} data={people.data} asked={asked} />}
      {!members && !people.data && !people.isPending && <Empty>{t('Введите имя и фамилию — как человек мог назвать себя во ВКонтакте.')}</Empty>}
      {members && inGroup.data && !inGroup.isPending && <PeopleView key={askedMembers} data={inGroup.data} asked={askedMembers} group={inGroup.data.group} />}
      {members && !inGroup.data && !inGroup.isPending && <Empty>{t('Укажите группу — и, если нужно, имя, дату рождения или город участника.')}</Empty>}
    </SearchLayout>
  );
}

function GroupHead({ g }: { g: VkGroupInfo }) {
  return (
    <div className="flex items-center gap-3 border-b border-line pb-3">
      <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-full border border-line bg-bg/70 text-mute">
        {g.photo ? <img src={g.photo} alt="" className="size-full object-cover" /> : <UsersRound size={20} />}
      </div>
      <div className="min-w-0">
        <a href={vkGroupUrl(g)} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 font-semibold hover:text-mint">
          {g.name || `club${g.id}`} <ExternalLink size={12} className="text-mute" />
        </a>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 font-mono text-xs text-dim">
          <span className="text-mute">club{g.id}</span>
          {g.members !== null && <span>{t('участников: {n}', { n: g.members.toLocaleString(locale()) })}</span>}
          {g.closed && <span>{t('закрытая группа')}</span>}
        </div>
      </div>
    </div>
  );
}

function PeopleView({ data, asked, group }: { data: VkPeople; asked: string; group?: VkGroupInfo }) {
  const [sort, setSort] = useState<Sort>('vk');
  const [shown, setShown] = useState(PAGE);
  const [marked, setMarked] = useState<ReadonlySet<number>>(new Set());
  const [adding, setAdding] = useState<PendingPage[] | null>(null);
  const items = useMemo(() => {
    if (sort === 'vk') return data.items;
    const list = [...data.items];
    if (sort === 'bdate') return list.sort((a, b) => bdateKey(a) - bdateKey(b));
    return list.sort((a, b) => `${a.lastName} ${a.firstName}`.localeCompare(`${b.lastName} ${b.firstName}`));
  }, [data, sort]);
  const toggle = (id: number) => setMarked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const page = (p: VkPerson): PendingPage => ({ site: `VK — ${vkPersonName(p) || `id${p.id}`}`, url: vkPersonUrl(p.id) });

  if (!data.items.length && !group) return <Empty>{t('ВКонтакте никого не нашёл. Уберите часть уточнений или проверьте написание имени.')}</Empty>;

  return (
    <Card className="animate-fade-up space-y-4">
      {group && <GroupHead g={group} />}
      {!data.items.length && <div className="py-4 text-center font-mono text-sm text-mute">{t('Среди участников группы никого не нашлось. Уберите часть уточнений или проверьте написание имени.')}</div>}
      <div className={clsx('flex flex-wrap items-center gap-x-4 gap-y-2', !data.items.length && 'hidden')}>
        <h2 className="text-lg font-bold">{group ? t('Участники') : t('Люди')}</h2>
        <span className="font-mono text-xs text-mute">
          {t('показано: {n}', { n: data.items.length })}
          {data.total > data.items.length && ` ${t('из {total} найденных VK', { total: data.total })}`}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {marked.size > 0 && (
            <Button size="sm" onClick={() => setAdding(data.items.filter((p) => marked.has(p.id)).map(page))}>
              <FolderPlus size={14} /> {t('В досье: {n}', { n: marked.size })}
            </Button>
          )}
          <Segmented
            value={sort}
            onChange={setSort}
            options={[{ value: 'vk', label: t('Как у VK') }, { value: 'bdate', label: t('По дате рождения') }, { value: 'name', label: t('По фамилии') }]}
          />
        </div>
      </div>

      <div className="divide-y divide-line">
        {items.slice(0, shown).map((p) => <PersonRow key={p.id} p={p} marked={marked.has(p.id)} onMark={() => toggle(p.id)} onAdd={() => setAdding([page(p)])} />)}
      </div>
      {items.length > shown && (
        <div className="text-center">
          <Button onClick={() => setShown(shown + PAGE)}>{t('Показать ещё {n}', { n: Math.min(PAGE, items.length - shown) })}</Button>
        </div>
      )}

      <AddPagesDialog
        open={!!adding}
        onOpenChange={(v) => !v && setAdding(null)}
        pages={adding ?? []}
        username={adding?.length === 1 ? adding[0]!.site.replace(/^VK — /, '') : asked}
        note={group ? t('Поиск по VK (участники группы): {query}', { query: asked }) : t('Поиск по VK (люди): {query}', { query: asked })}
      />
    </Card>
  );
}

function PersonRow({ p, marked, onMark, onAdd }: { p: VkPerson; marked: boolean; onMark: () => void; onAdd: () => void }) {
  const name = vkPersonName(p) || `id${p.id}`;
  const bdate = vkPersonBdate(p);
  const place = [p.city, p.country].filter(Boolean).join(', ');
  // Поиск по базе: «Фамилия Имя» и дата, если в анкете она полная.
  const baseQuery = [p.lastName, p.firstName, p.byear !== null && p.bday !== null ? bdate : ''].filter(Boolean).join(' ');
  return (
    <div className="flex items-center gap-3 py-2.5">
      <input type="checkbox" checked={marked} onChange={onMark} className="size-4 shrink-0 cursor-pointer accent-mint" aria-label={t('Отметить')} />
      <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-full border border-line bg-bg/70 text-mute">
        {p.photo ? <img src={p.photo} alt="" loading="lazy" className="size-full object-cover" /> : <User size={20} />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <a href={vkPersonUrl(p.id)} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 font-semibold hover:text-mint">
            {name} <ExternalLink size={12} className="text-mute" />
          </a>
          {p.nick && <span className="text-sm text-dim">«{p.nick}»</span>}
          {p.closed && <Tag tone="dim"><Lock size={11} /> {t('закрытый профиль')}</Tag>}
          {p.deactivated && <Tag tone="warn">{t('страница удалена')}</Tag>}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-dim">
          <span className="text-mute">id{p.id}</span>
          {bdate && <span>{bdate}</span>}
          {place && <span>{place}</span>}
          {p.phones.map((ph) => <span key={ph} className="inline-flex items-center gap-1"><Phone size={11} /> {ph}</span>)}
        </div>
      </div>
      {baseQuery && (
        <Link to="/search" search={{ q: baseQuery }} className="shrink-0 rounded p-2 text-dim hover:text-mint" title={t('Искать это имя в базе утечек')}>
          <Search size={16} />
        </Link>
      )}
      <button type="button" onClick={onAdd} className="shrink-0 cursor-pointer rounded p-2 text-dim hover:text-mint" title={t('Добавить страницу в досье')}>
        <FolderPlus size={16} />
      </button>
    </div>
  );
}
