import { parseVkGroupRef, VK_PEOPLE_PAGE, type VkGroupInfo, type VkMembers, type VkMembersQuery, type VkPeople, type VkPeopleQuery, type VkPerson } from '@ft/shared';
import { proxied } from './photos.ts';
import { VkError, type VkPool } from './pool.ts';

// Поиск людей ВКонтакте (users.search) — перенос SearchUsers настольного d.s.Stalker (svkapi.pas): строка имени,
// части даты рождения и родной город; те же поля анкеты. Отличия: токен из пула, до 1000 человек за запрос (там —
// 20 по умолчанию), ничего не сохраняется, аватары идут через /geo/vk-photo (см. photos.ts).

/** Длиннее — не адрес аватара; в пути /geo/vk-photo он ещё удлиняется на треть (предел параметра — 5000). */
const PHOTO_URL_MAX = 2000;
const FIELDS = 'nickname,bdate,photo_100,contacts,city,country';

const str = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 200) : '');
const title = (v: unknown) => (v && typeof v === 'object' ? str((v as { title?: unknown }).title) : '');

/** «7.3.1990» / «7.3» → части; чего нет или что не число — null. */
function bdate(v: unknown): Pick<VkPerson, 'bday' | 'bmonth' | 'byear'> {
  const [d, m, y] = str(v).split('.').map((x) => (/^\d{1,4}$/.test(x) ? Number(x) : null));
  const ok = (n: number | null | undefined, min: number, max: number) => (n != null && n >= min && n <= max ? n : null);
  return { bday: ok(d, 1, 31), bmonth: ok(m, 1, 12), byear: ok(y, 1900, 2100) };
}

/** Поле телефона в анкете — свободный текст: номером считается то, где 7–15 цифр. */
function phone(v: unknown): string | null {
  const s = str(v).slice(0, 40);
  const digits = s.replace(/\D/g, '').length;
  return digits >= 7 && digits <= 15 ? s : null;
}

/** Своё фото: заглушки VK (камера, «удалён», сообщество без картинки) — не фото. */
function photo(v: unknown): string | null {
  // Не str(): адреса CDN VK с подписью длиннее 200 знаков, обрезанный отвечает отказом.
  const url = typeof v === 'string' && v.length <= PHOTO_URL_MAX ? v.trim() : '';
  if (!/^https:\/\//.test(url) || /\/images\/(camera|deactivated|community)_/.test(url)) return null;
  return proxied(url);
}

export function searchVkPeople(pool: VkPool, q: VkPeopleQuery, signal?: AbortSignal): Promise<VkPeople> {
  return search(pool, q, {}, signal);
}

/** Отказ по самой группе: нет такой либо её участники закрыты. */
export class VkGroupError extends Error {
  constructor(readonly code: 'GROUP_BAD' | 'GROUP_NOT_FOUND' | 'GROUP_NO_ACCESS') {
    super(code);
  }
}

/** Группа по ссылке / имени / номеру (groups.getById). В 5.131 ответ — массив, в новых версиях — { groups }. */
async function groupInfo(pool: VkPool, ref: string, signal?: AbortSignal): Promise<VkGroupInfo> {
  const id = parseVkGroupRef(ref);
  if (!id) throw new VkGroupError('GROUP_BAD');
  let response: unknown;
  try {
    ({ response } = await pool.call('groups.getById', { group_id: id, fields: 'members_count' }, { signal }));
  } catch (e) {
    // 100 — неверный group_id, 125 — неверный номер группы: для пользователя это «нет такой группы».
    if (e instanceof VkError && e.code === 'API' && (e.apiCode === 100 || e.apiCode === 125)) throw new VkGroupError('GROUP_NOT_FOUND');
    throw e;
  }
  const list = Array.isArray(response) ? response : (response as { groups?: unknown } | null)?.groups;
  const g = Array.isArray(list) ? (list[0] as Record<string, unknown> | undefined) : undefined;
  // Короткое имя человека VK тоже «находит» — type отличает группу; удалённая группа приходит с deactivated.
  if (!g || typeof g.id !== 'number' || g.id <= 0 || typeof g.deactivated === 'string') throw new VkGroupError('GROUP_NOT_FOUND');
  return {
    id: g.id,
    name: str(g.name),
    screenName: /^[a-z0-9_.]{2,64}$/i.test(str(g.screen_name)) ? str(g.screen_name) : '',
    members: typeof g.members_count === 'number' ? g.members_count : null,
    closed: g.is_closed === 1 || g.is_closed === 2,
    photo: photo(g.photo_100),
  };
}

/** Участники группы, подходящие под имя и уточнения: users.search с group_id. */
export async function searchVkMembers(pool: VkPool, q: VkMembersQuery, signal?: AbortSignal): Promise<VkMembers> {
  const group = await groupInfo(pool, q.group, signal);
  try {
    return { ...(await search(pool, q, { group_id: String(group.id) }, signal)), group };
  } catch (e) {
    // 15 / 203 / 7 — доступ к участникам закрыт (закрытая группа, токен не её участник).
    if (e instanceof VkError && e.code === 'API' && (e.apiCode === 15 || e.apiCode === 203 || e.apiCode === 7)) throw new VkGroupError('GROUP_NO_ACCESS');
    throw e;
  }
}

async function search(
  pool: VkPool,
  q: { q?: string | null; day?: number | null; month?: number | null; year?: number | null; city?: string | null },
  extra: Record<string, string>,
  signal?: AbortSignal,
): Promise<VkPeople> {
  const params: Record<string, string> = { sort: '0', fields: FIELDS, count: String(VK_PEOPLE_PAGE), ...extra };
  if (q.q) params.q = q.q;
  if (q.day != null) params.birth_day = String(q.day);
  if (q.month != null) params.birth_month = String(q.month);
  if (q.year != null) params.birth_year = String(q.year);
  if (q.city) params.hometown = q.city;
  const { response } = await pool.call('users.search', params, { signal });
  const r = (response ?? {}) as { count?: unknown; items?: unknown };
  const raw = Array.isArray(r.items) ? (r.items as Record<string, unknown>[]) : [];

  const items: VkPerson[] = [];
  const seen = new Set<number>();
  for (const u of raw) {
    const id = typeof u?.id === 'number' && Number.isSafeInteger(u.id) && u.id > 0 ? u.id : null;
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      firstName: str(u.first_name),
      lastName: str(u.last_name),
      nick: str(u.nickname),
      ...bdate(u.bdate),
      city: title(u.city),
      country: title(u.country),
      closed: u.is_closed === true,
      deactivated: typeof u.deactivated === 'string',
      phones: [...new Set([phone(u.mobile_phone), phone(u.home_phone)].filter((p): p is string => !!p))],
      photo: photo(u.photo_100),
    });
  }
  return { total: typeof r.count === 'number' ? r.count : items.length, items };
}
