import { VK_PEOPLE_PAGE, type VkPeople, type VkPeopleQuery, type VkPerson } from '@ft/shared';
import { proxied } from './photos.ts';
import type { VkPool } from './pool.ts';

// Поиск людей ВКонтакте (users.search) — перенос SearchUsers настольного d.s.Stalker (svkapi.pas): строка имени,
// части даты рождения и родной город; те же поля анкеты. Отличия: токен из пула, до 1000 человек за запрос (там —
// 20 по умолчанию), ничего не сохраняется, аватары идут через /geo/vk-photo (см. photos.ts).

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

/** Своё фото: заглушки VK (камера, «удалён») — не фото. */
function photo(v: unknown): string | null {
  const url = str(v);
  if (!/^https:\/\//.test(url) || /\/images\/(camera|deactivated)_/.test(url)) return null;
  return proxied(url);
}

export async function searchVkPeople(pool: VkPool, q: VkPeopleQuery, signal?: AbortSignal): Promise<VkPeople> {
  const params: Record<string, string> = { q: q.q, sort: '0', fields: FIELDS, count: String(VK_PEOPLE_PAGE) };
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
