import { z } from 'zod';

// «Поиск по VK» → люди: users.search по имени с уточнением датой рождения и родным городом — то, что делала
// вкладка поиска людей настольного d.s.Stalker (svkapi.pas, SearchUsers).

/** Сколько человек VK отдаёт на один запрос users.search (больше не листается). */
export const VK_PEOPLE_PAGE = 1000;
export const VK_PEOPLE_YEAR_MIN = 1920;

const part = (min: number, max: number) => z.number().int().min(min).max(max).nullish();

export const VkPeopleQuery = z.object({
  /** Имя и фамилия (строка поиска VK). */
  q: z.string().trim().min(1).max(100),
  day: part(1, 31),
  month: part(1, 12),
  year: part(VK_PEOPLE_YEAR_MIN, 2100),
  /** Родной город (hometown) — текстом, как в анкете. */
  city: z.string().trim().max(100).nullish(),
});
export type VkPeopleQuery = z.infer<typeof VkPeopleQuery>;

/** Почему запрос не годится (текст для страницы) или null. Части даты независимы: можно только год или день и месяц. */
export function vkPeopleProblem(
  q: { q?: string | null; day?: number | null; month?: number | null; year?: number | null },
  now = new Date(),
  /** Имя необязательно (поиск среди участников группы). */
  nameOptional = false,
): string | null {
  if (!nameOptional && !(q.q ?? '').trim()) return 'Введите имя и фамилию';
  const whole = (v: number | null | undefined, min: number, max: number) => v == null || (Number.isInteger(v) && v >= min && v <= max);
  if (!whole(q.day, 1, 31)) return 'День рождения — число от 1 до 31';
  if (!whole(q.month, 1, 12)) return 'Месяц рождения — число от 1 до 12';
  if (!whole(q.year, VK_PEOPLE_YEAR_MIN, now.getUTCFullYear() - 10)) return 'Год рождения задан неверно';
  if (q.day != null && q.month != null) {
    // Год не задан — берётся високосный: 29 февраля допустимо.
    const d = new Date(Date.UTC(q.year ?? 2000, q.month - 1, q.day));
    if (d.getUTCMonth() !== q.month - 1) return 'Такой даты не существует';
  }
  return null;
}

export interface VkPerson {
  id: number;
  firstName: string;
  lastName: string;
  /** Отчество / ник из анкеты (nickname). */
  nick: string;
  /** Дата рождения: что открыто в анкете — день и месяц, иногда и год. */
  bday: number | null;
  bmonth: number | null;
  byear: number | null;
  city: string;
  country: string;
  /** Закрытый профиль. */
  closed: boolean;
  /** Страница удалена или заблокирована. */
  deactivated: boolean;
  /** Телефоны из анкеты (как написаны; там бывает и произвольный текст — берётся только похожее на номер). */
  phones: string[];
  /** Аватар 100 px через сервер сайта (/geo/vk-photo/…); null — нет своего фото. */
  photo: string | null;
}

export interface VkPeople {
  /** Сколько человек VK нашёл всего. */
  total: number;
  items: VkPerson[];
}

export const vkPersonUrl = (id: number) => `https://vk.com/id${id}`;
export const vkPersonName = (p: Pick<VkPerson, 'firstName' | 'lastName'>) => `${p.firstName} ${p.lastName}`.trim();

const two = (n: number) => String(n).padStart(2, '0');
/** «07.03.1990», «07.03» или '' — как дата открыта в анкете. */
export function vkPersonBdate(p: Pick<VkPerson, 'bday' | 'bmonth' | 'byear'>): string {
  if (p.bday === null || p.bmonth === null) return p.byear === null ? '' : String(p.byear);
  return `${two(p.bday)}.${two(p.bmonth)}${p.byear === null ? '' : `.${p.byear}`}`;
}

// Участники группы: тот же users.search с group_id — VK сам ищет среди участников сообщества, качать весь список
// (как делал настольный d.s.Stalker: groups.getMembers в локальную базу, потом отбор) не нужно.

export const VkMembersQuery = VkPeopleQuery.extend({
  /** Группа: ссылка, короткое имя или номер (parseVkGroupRef). */
  group: z.string().trim().min(1).max(200),
  /** Имя необязательно: без него — участники, подходящие под уточнения, или просто первые по порядку VK. */
  q: z.string().trim().max(100).nullish(),
});
export type VkMembersQuery = z.infer<typeof VkMembersQuery>;

/**
 * Группа из того, что ввёл пользователь, — значение для group_id: номер или короткое имя. Понимает ссылки
 * vk.com/club123, /public123, /event123, /имя (и m.vk.com, vk.ru), «club123», «-123», «123», «имя». null — не группа.
 */
export function parseVkGroupRef(input: string): string | null {
  let s = input.trim();
  const url = /^(?:https?:\/\/)?(?:m\.|www\.)?vk\.(?:com|ru)\/([^?#]*)/i.exec(s);
  if (url) s = url[1]!.replace(/\/+$/, '');
  else if (/[\/\s]/.test(s)) return null;
  s = s.replace(/^@/, '');
  const num = /^(?:-|club|public|event)?(\d{1,12})$/i.exec(s);
  if (num) return Number(num[1]) > 0 ? String(Number(num[1])) : null;
  return /^[a-z0-9_.]{2,64}$/i.test(s) ? s.toLowerCase() : null;
}

export interface VkGroupInfo {
  id: number;
  name: string;
  screenName: string;
  /** Сколько участников (VK отдаёт не всегда). */
  members: number | null;
  /** Закрытая или частная группа. */
  closed: boolean;
  /** Картинка группы через сервер сайта; null — нет. */
  photo: string | null;
}

export interface VkMembers extends VkPeople {
  group: VkGroupInfo;
}

export const vkGroupUrl = (g: Pick<VkGroupInfo, 'id' | 'screenName'>) => `https://vk.com/${g.screenName || `club${g.id}`}`;
