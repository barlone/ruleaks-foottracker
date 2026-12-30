// Каталог видов поиска шлюза dsstalker-api-gate.
// Пути и имена параметров повторяют app/api/endpoints.py и app/api/client.py бота
// (pyruleaks-bot): сайт ходит в тот же API с токеном пользователя.

export type SearchService = 'ruleaks' | 'tgcmnts';

export interface SearchKind {
  id: string;
  label: string;
  /** Имя query-параметра шлюза для основного значения. */
  param: string;
  /** Путь raw-поиска (быстрый, по индексу). */
  raw: string;
  /** Путь deep-поиска (связи, тяжёлый). null — глубокого поиска нет. */
  deep: string | null;
  placeholder: string;
  service: SearchService;
}

const rl = (p: string) => `/ruleaks/v1/${p}`;

export const SEARCH_KINDS = [
  { id: 'phone', label: 'Телефон', param: 'phone', raw: rl('raw_search.byphone'), deep: rl('deep_search.byphone'), placeholder: '+7 916 123-45-67' },
  { id: 'email', label: 'Email', param: 'email', raw: rl('raw_search.byemail'), deep: rl('deep_search.byemail'), placeholder: 'user@mail.ru' },
  { id: 'name', label: 'ФИО (+ дата рождения)', param: 'name1', raw: rl('raw_search.bypartname_bday'), deep: null, placeholder: 'Иванов Иван Иванович 01.02.1990 · Иванов И* И* 01.02.1990' },
  { id: 'tgid', label: 'Telegram ID', param: 'tgid', raw: rl('raw_search.bytgid'), deep: rl('deep_search.bytgid'), placeholder: '123456789' },
  { id: 'inn', label: 'ИНН', param: 'inn', raw: rl('raw_search.byinn'), deep: rl('deep_search.byinn'), placeholder: '771234567890' },
  { id: 'snils', label: 'СНИЛС', param: 'snils', raw: rl('raw_search.bysnils'), deep: rl('deep_search.bysnils'), placeholder: '123-456-789 01' },
  { id: 'pasp', label: 'Паспорт РФ', param: 'pasp', raw: rl('raw_search.bypasp'), deep: rl('deep_search.bypasp'), placeholder: '4510 123456' },
  { id: 'fpasp', label: 'Загранпаспорт', param: 'fpasp', raw: rl('raw_search.byfpasp'), deep: rl('deep_search.byfpasp'), placeholder: '75 1234567' },
  { id: 'plate', label: 'Госномер', param: 'plate', raw: rl('raw_search.byplate'), deep: rl('deep_search.byplate'), placeholder: 'А123ВС777' },
  { id: 'vin', label: 'VIN', param: 'vin', raw: rl('raw_search.byvin'), deep: rl('deep_search.byvin'), placeholder: 'XTA210990Y1234567' },
  { id: 'card', label: 'Банковская карта', param: 'card', raw: rl('raw_search.bycard'), deep: rl('deep_search.bycard'), placeholder: '2200 1234 5678 9012' },
  { id: 'link', label: 'Ссылка на соцсеть', param: 'link', raw: rl('raw_search.bylink'), deep: rl('deep_search.bylink'), placeholder: 'vk.com/id1' },
  { id: 'fbid', label: 'Facebook ID', param: 'fbid', raw: rl('raw_search.byfbid'), deep: rl('deep_search.byfbid'), placeholder: '100001234567890' },
  { id: 'ip', label: 'IP-адрес', param: 'ip', raw: rl('raw_search.byip'), deep: rl('deep_search.byip'), placeholder: '95.31.18.119' },
  { id: 'milpn', label: 'Личный номер (воен.)', param: 'milpn', raw: rl('raw_search.bymilpn'), deep: rl('deep_search.bymilpn'), placeholder: 'Х-136096' },
  { id: 'bsvid', label: 'Свид. о рождении', param: 'bsvid', raw: rl('raw_search.bybsvid'), deep: rl('deep_search.bybsvid'), placeholder: 'I-МЮ123456' },
  { id: 'orgnn', label: 'ИНН организации', param: 'orgnn', raw: rl('raw_search.byorgnn'), deep: null, placeholder: '7701234567' },
  { id: 'addr', label: 'Адрес', param: 'addr1', raw: rl('raw_search.bypartaddr'), deep: null, placeholder: 'Москва Тверская 7' },
].map((k) => ({ ...k, service: 'ruleaks' as const })) satisfies SearchKind[];

export type SearchKindId = (typeof SEARCH_KINDS)[number]['id'];

export function findKind(id: string): SearchKind | undefined {
  return SEARCH_KINDS.find((k) => k.id === id);
}

// ---------------------------------------------------------------------------
// Автоопределение вида поиска — порт бота: app/core/input_detector.py (маски, контрольные
// суммы) и app/bot/search_type_suggester.py (ранжирование). Бот по введённой строке
// показывает кнопки подходящих видов поиска; сайт — пункты «Авто: …» в списке критериев.
// Отличие от бота: в цифровых значениях пробелы, дефисы и скобки не мешают
// («+7 953 952-62-73» — телефон), сайту их удобно вставлять как есть.
// ---------------------------------------------------------------------------

const RE = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  phone: /^\+?[78]9\d{9}$/,
  // Код региона необязателен; прицепы — «АВ1234».
  plate: /^(?:[А-ЯЁа-яёA-Za-z]{1,2}\d{3,4}[А-ЯЁа-яёA-Za-z]{2}|[А-ЯЁа-яёA-Za-z]{2}\d{4})(?:[-\s]?\d{2,3})?$/,
  vin: /^[A-Z0-9]{17}$/i,
  card: /^[245]\d{15,19}$/,
  fbid: /^1000\d{11,12}$/,
  tgid: /^\d{5,15}$/,
  tgnik: /^@[A-Za-z][A-Za-z0-9_]{3,31}$/,
  snils: /^\d{11}$/,
  inn: /^\d{12}$/,
  pasp: /^\d{10}$/,
  fpasp: /^\d{2}[-\s]?\d{7}$/,
  bsvid: /^[IVXLCDM]{1,4}[\s-]?[A-ZА-ЯЁ]{2}\d{6}$/i,
  // Серия — одна или две буквы («Х-136096», «МТ-128298»); с двумя разделитель обязателен: «АВ123477» — номер прицепа.
  milpn: /^(?:[A-Za-zА-ЯЁа-яё][-\s]?|[A-Za-zА-ЯЁа-яё]{2}[-\s])\d{6}$/,
  link: /^https?:\/\/\S+/,
  // Ссылки на соцсети без схемы — удобство сайта (в боте только http(s)://).
  linkBare: /^(www\.)?(vk\.com|ok\.ru|t\.me|instagram\.com|facebook\.com)\/\S+/i,
  ip: /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/,
  addr: /^(?=(?:\S+\s+){2,5}\S+$)(?:[А-Яа-яЁё]+(?:-[А-Яа-яЁё]+)?\s+){2,3}(?:д(?:ом)?\.?\s*)?\d+[А-Яа-яЁё]?(?:\s+(?:кв(?:артира)?\.?\s*)?\d+)?$/i,
  orgnn: /^\d{10}$/,
};

/** СНИЛС: контрольное число по последним двум цифрам. */
function snilsOk(s: string): boolean {
  if (s.length !== 11) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(s[i]) * (9 - i);
  const control = sum < 100 ? sum : sum === 100 || sum === 101 ? 0 : sum % 101 === 100 ? 0 : sum % 101;
  return control === Number(s.slice(9));
}

/** Номер карты: алгоритм Луна. Длиннее 19 цифр — номер счёта, у него другая схема, принимаем. */
function cardOk(s: string): boolean {
  if (s.length > 19) return true;
  let sum = 0;
  let dbl = false;
  for (let i = s.length - 1; i >= 0; i--) {
    let d = Number(s[i]);
    if (dbl && (d *= 2) > 9) d -= 9;
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

// --- Поиск по ФИО: инициалы, дата рождения, уточнение по адресу (шлюз 1.40–1.41) ---
// «Иванов Иван Иванович 01.02.1990», «Иванов И* И* 01.02.1990», «Иванов И.И.», «Иванов *.02.1990»,
// «Иванов Иван +адрес:Курган», «01.02.1990 +адрес:Курган». Уточнение — хвост «+ключ:значение», как в боте
// (app/core/name_refinement.py); с ним запрос идёт в raw_search.bypartname_bday_addr.

const NAME_DATE_RE = /(?:^|[\s.,])((?:\d{2}|\*)[.\-/](?:\d{2}|\*)[.\-/](?:\d{4}|\*))$/;
/** «+» перед буквой — начало уточнения («+7900…» — телефон, не уточнение). */
const NAME_REFINE_RE = /(?:^|\s)\+(?=\p{L})/u;
const NAME_ADDR_KEYS = ['адрес', 'addr', 'address']; // i18n-ignore: ключи уточнения
/** Все буквы кириллицы, не только русские: «Іваненко», «Ґалаґан», «Әлия». */
const CYR = '[\\u0400-\\u0481\\u048A-\\u052F]';
/** Апостроф внутри имени: «Д'Артаньян», «Мар'яна». */
const NAME_PART_RE = new RegExp(`^${CYR}+(?:[-']${CYR}+)*$`);
const NAME_INITIAL_RE = new RegExp(`^${CYR}\\*$`);
/** Апострофы, какими их набирают (’ ‘ ʼ ` ´ ′), — к одному знаку; буква со значком отдельным символом (и + ̆) — к одной букве. */
const nameText = (s: string) => s.normalize('NFC').replace(/[\u2019\u2018\u02bc\u0060\u00b4\u2032]/g, "'");
const letters = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '').length;

const NAME_PROBLEMS = {
  refine: 'Уточнение по адресу пишется в конце запроса как «+адрес:слово», например «Иванов Иван 12.01.1998 +адрес:Курган»',
  addr: 'Уточнение по адресу — одно слово из адреса (город, улица), не короче двух букв или цифр',
  chars: 'В ФИО — только буквы, дефис и апостроф, не больше трёх частей; инициал — одна буква («И», «И.» или «И*»)',
  noName: 'Без ФИО ищем только по полной дате рождения с уточнением по адресу',
  initials: 'Инициалы — только рядом с частью ФИО из трёх и более букв',
  oneInitial: 'Один инициал — только с полной датой рождения; без неё — фамилия и оба инициала',
  date: 'Дата рождения записана неверно: день 01–31, месяц 01–12, год — четыре цифры (например 12.01.1998)',
  first: 'Первая часть ФИО обязательна — «*» можно ставить только вместо второй и третьей',
} as const;

export interface NameQuery {
  /** Части ФИО, до трёх: слово, инициал (одна буква) или «*» — часть не задана. */
  names: string[];
  /** Дата рождения как введена: день, месяц, год; «*» — часть не задана. */
  date: { day: string; month: string; year: string } | null;
  /** Уточнение по адресу — одно слово в верхнем регистре; null — уточнения нет. */
  addr: string | null;
  /** Запрос без уточнения, как введён. */
  base: string;
  /** В запросе есть хвост «+…» (пусть и с ошибкой). */
  refined: boolean;
  /** Почему по такому запросу искать нельзя (текст для пользователя); null — можно. */
  problem: string | null;
}

/** Разбор запроса поиска по ФИО. Правила — как у шлюза (partNameBDayParams, checkPartNameInitials). */
export function parseNameQuery(raw: string): NameQuery {
  const v = nameText(raw).trim();
  const at = v.search(NAME_REFINE_RE);
  const base = (at < 0 ? v : v.slice(0, at)).trim();
  let addr: string | null = null;
  let problem: string | null = null;
  if (at >= 0) {
    const tail = v.slice(at).trim().slice(1);
    const colon = tail.indexOf(':');
    const value = colon < 0 ? '' : tail.slice(colon + 1).trim();
    if (colon < 0 || !NAME_ADDR_KEYS.includes(tail.slice(0, colon).trim().toLowerCase())) problem = NAME_PROBLEMS.refine;
    else if (!/^[\p{L}\p{N}\-./,]+$/u.test(value) || letters(value) < 2) problem = NAME_PROBLEMS.addr;
    else addr = value.toUpperCase().replace(/Ё/g, 'Е'); // i18n-ignore: буквы
  }
  const dm = NAME_DATE_RE.exec(base);
  const dp = dm ? dm[1]!.split(/[.\-/]/) : null;
  const date = dp ? { day: dp[0]!, month: dp[1]!, year: dp[2]! } : null;
  const namePart = dm ? base.slice(0, dm.index) : base;
  // «И*И*» — два инициала без пробела.
  const tokens = namePart.replace(/\*(?=\p{L})/gu, '* ').split(/[\s.,]+/).filter(Boolean);
  // «И*» — инициал: звёздочка после одной буквы, как у шлюза.
  const names = tokens.map((w) => (NAME_INITIAL_RE.test(w) ? w[0]! : w));
  const fullDate = !!date && date.day !== '*' && date.month !== '*' && date.year !== '*';
  // Невозможная дата (99.99.0000) до шлюза не доходит: его отказ пришёл бы по-английски.
  if (!problem && date) {
    const part = (v: string, min: number, max: number) => v === '*' || (Number(v) >= min && Number(v) <= max);
    const days = date.month === '*' ? 31 : new Date(Date.UTC(date.year === '*' ? 2000 : Number(date.year), Number(date.month), 0)).getUTCDate();
    if (!part(date.month, 1, 12) || !part(date.year, 1800, 2200) || !part(date.day, 1, days)) problem = NAME_PROBLEMS.date;
  }
  if (!problem) {
    const given = names.filter((w) => w !== '*');
    const initials = given.filter((w) => letters(w) === 1).length;
    const long = given.filter((w) => letters(w) > 2).length;
    if (names.length > 3 || given.some((w) => !NAME_PART_RE.test(w))) problem = NAME_PROBLEMS.chars;
    else if (!given.length) problem = fullDate && addr ? null : NAME_PROBLEMS.noName;
    else if (names[0] === '*') problem = NAME_PROBLEMS.first;
    else if (initials && !long) problem = NAME_PROBLEMS.initials;
    else if (initials && !fullDate && !(initials === 2 && long === 1)) problem = NAME_PROBLEMS.oneInitial;
  }
  return { names, date, addr, base, refined: at >= 0, problem };
}

/** Почему запрос по ФИО не годится (русский текст) или null. */
export function nameQueryProblem(raw: string): string | null {
  return parseNameQuery(raw).problem;
}

/** Запрос по ФИО с уточнением по адресу (пустое уточнение — без хвоста). */
export function withNameAddr(base: string, addr: string): string {
  const a = addr.trimStart();
  return a ? `${base.trim()} +адрес:${a}`.trimStart() : base.trim(); // i18n-ignore: ключ уточнения
}

/** Похоже ли введённое на запрос по ФИО (для автоопределения): ошибка в правилах шлюза — всё равно «похоже». */
function looksLikeName(raw: string): boolean {
  const q = parseNameQuery(raw);
  if (q.names.length > 3 || q.names.some((w) => w !== '*' && !NAME_PART_RE.test(w))) return false;
  if (!q.names.length) return !!q.date || q.refined;
  // Фамилия — первой и не инициалом: одиночная буква с цифрами — это номер, а не ФИО.
  if (letters(q.names[0]!) < 2) return false;
  return q.names.length > 1 || !!q.date || q.refined;
}

/**
 * «Иванов И.А. 01.02.1990» → «Иванов И А 01.02.1990» (normalize_name бота): инициалы — отдельные буквы,
 * уточнение по адресу — в верхнем регистре. Запрос, который не разобрать, остаётся как есть.
 */
function normalizeName(v: string): string {
  const q = parseNameQuery(v);
  const date = q.date ? `${q.date.day}.${q.date.month}.${q.date.year}` : '';
  const out = [...q.names, date].filter(Boolean).join(' ');
  return q.refined ? (q.addr ? withNameAddr(out, q.addr) : `${out} ${v.trim().slice(v.trim().search(NAME_REFINE_RE)).trim()}`.trim()) : out;
}

/** Все подходящие виды поиска в порядке проверки бота (InputDetector.detect). */
function detectAll(raw: string): SearchKindId[] {
  const t = raw.trim();
  if (!t) return [];
  // Цифровое значение с разделителями — проверяем без них.
  const v = /^[\d\s\-+()]+$/.test(t) && /\d/.test(t) ? t.replace(/[\s\-()]/g, '') : t;
  const out: SearchKindId[] = [];
  const add = (k: SearchKindId, ok: boolean) => ok && !out.includes(k) && out.push(k);
  add('email', RE.email.test(v));
  add('phone', RE.phone.test(v));
  add('plate', RE.plate.test(v));
  add('vin', RE.vin.test(v));
  add('card', RE.card.test(v) && cardOk(v));
  add('fbid', RE.fbid.test(v));
  add('tgid', RE.tgid.test(v) || RE.tgnik.test(v));
  add('snils', RE.snils.test(v) && snilsOk(v));
  add('inn', RE.inn.test(v));
  add('pasp', RE.pasp.test(v));
  add('fpasp', RE.fpasp.test(t) || RE.fpasp.test(v));
  add('bsvid', RE.bsvid.test(v));
  add('milpn', RE.milpn.test(v));
  add('link', RE.link.test(v) || RE.linkBare.test(v));
  add('ip', RE.ip.test(v));
  add('name', looksLikeName(t));
  add('orgnn', RE.orgnn.test(v));
  add('addr', RE.addr.test(v));
  return out;
}

// Ранжирование (search_type_suggester.py): меньше — выше.
const PRIORITY: Record<SearchKindId, number> = {
  phone: 20, email: 10, name: 12, vin: 8, plate: 9, pasp: 18, fpasp: 17, milpn: 16, card: 19,
  tgid: 40, fbid: 35, inn: 22, snils: 21, bsvid: 13, link: 7, ip: 6, orgnn: 30, addr: 32,
};

function score(k: SearchKindId, raw: string): number {
  let s = PRIORITY[k] ?? 100;
  const digits = raw.trim().replace(/[\s\-()]/g, '');
  if (/^\d+$/.test(digits)) {
    const n = digits.length;
    const adj: Partial<Record<number, Partial<Record<SearchKindId, number>>>> = {
      9: { fpasp: -15, tgid: 10 },
      10: { pasp: -15, orgnn: -10, tgid: 8 },
      11: { phone: -10, snils: -6, tgid: 6 },
      12: { inn: -8, tgid: 5 },
    };
    s += adj[n]?.[k] ?? 0;
  }
  return s;
}

/** Сколько вариантов «Авто: …» показывать — как кнопок в боте. */
export const MAX_DETECTED_KINDS = 4;

/** Подходящие виды поиска для введённой строки, самый вероятный — первым. */
export function detectKinds(raw: string): SearchKindId[] {
  const found = detectAll(raw);
  return found
    .map((k, i) => ({ k, i, s: score(k, raw) }))
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .slice(0, MAX_DETECTED_KINDS)
    .map((x) => x.k);
}

/** Самый вероятный вид поиска (или null). */
export function detectKind(raw: string): SearchKindId | null {
  return detectKinds(raw)[0] ?? null;
}

// ---------------------------------------------------------------------------
// Нормализация значения и параметры запроса — порт InputNormalizer (app/core/normalizers.py)
// и _build_payload (app/bot/handlers/search.py) бота.
// ---------------------------------------------------------------------------

const LAT_TO_CYR: Record<string, string> = { A: 'А', B: 'В', E: 'Е', K: 'К', M: 'М', H: 'Н', O: 'О', P: 'Р', C: 'С', T: 'Т', Y: 'У', X: 'Х' }; // i18n-ignore: таблица букв
const CYR_TO_LAT: Record<string, string> = {
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X',
  Ж: 'X', З: '3', И: 'I', Л: 'L', П: 'P', Ф: 'F', Ь: '', Ъ: '', Ы: 'Y', Э: 'E',
};
const mapChars = (s: string, m: Record<string, string>) => [...s].map((c) => m[c] ?? c).join('');

/**
 * Служебные слова адреса, которые не ищутся: база хранит адрес неупорядоченным набором фрагментов (makesrhstr),
 * а у записи в утечке «г.», «кв.» и т.п. может и не быть — с ними в запросе она не найдётся. К тому же шлюз берёт
 * только первые шесть слов, и служебные заняли бы место значимых.
 */
const ADDR_STOP_WORDS = new Set([
  'г', 'гор', 'город', 'ул', 'улица', 'д', 'дом', 'к', 'корп', 'корпус', 'кв', 'квартира', 'с', 'село', 'им', 'имени', // i18n-ignore: слова для разбора адреса
]);

/**
 * «г.Краснодар, ул. им.70-летия Октября 1/2, 60» → «Краснодар 70-летия Октября 1/2 60»: знаки препинания — в пробелы
 * (кроме «/» и «-» внутри слова: 1/2, 70-летия), служебные слова убираются, пробелы схлопываются.
 */
export function normalizeAddr(raw: string): string {
  return raw
    .replace(/[^\p{L}\p{N}/-]+/gu, ' ')
    .split(' ')
    .map((w) => w.replace(/^[/-]+|[/-]+$/g, ''))
    .filter((w) => w && !ADDR_STOP_WORDS.has(w.toLowerCase()))
    .join(' ');
}

/**
 * Telegram ID из записи: цифры, в том числе с пробелами («123 456 789») и с «ID» впереди. Ник или ссылка — null:
 * цифры внутри них (ivan_1985, t.me/ivan99) — не ID, а поиск по ним нашёл бы постороннего.
 */
export function tgIdOf(raw: string): string | null {
  const digits = raw.trim().replace(/^(?:tg\s*)?id\s*[:#№]?\s*/i, '').replace(/(?<=\d)[\s\u00a0-]+(?=\d)/g, ''); // i18n-ignore: «-100…» — группа, не человек
  return /^\d{1,15}$/.test(digits) ? digits : null;
}

/** Значение в том виде, в каком его отправляет бот (InputNormalizer.normalize). */
export function normalizeQuery(kind: string, raw: string): string {
  const v = raw.trim();
  switch (kind) {
    case 'phone': {
      const d = v.replace(/\D/g, '');
      if (d.length === 11 && (d[0] === '8' || d[0] === '7')) return `7${d.slice(1)}`;
      if (d.length === 10) return `7${d}`;
      return d;
    }
    case 'email':
      return v.toLowerCase();
    case 'plate':
      return mapChars(v.toUpperCase().replace(/[\s-]/g, ''), LAT_TO_CYR);
    case 'vin':
      return mapChars(v.toUpperCase().replace(/\s/g, ''), CYR_TO_LAT);
    case 'pasp':
    case 'fbid':
      return v.replace(/\D/g, '');
    case 'tgid':
      // Не ID и не ник с «@» — как есть: поиск ответит «неверные параметры», а не найдёт постороннего по цифрам из ника.
      return tgIdOf(v) ?? v;
    case 'fpasp':
    case 'inn':
    case 'snils':
    case 'card':
    case 'orgnn':
      return v.replace(/[\s-]/g, '');
    case 'bsvid':
      return mapChars(v.toUpperCase().replace(/[\s-]/g, ''), LAT_TO_CYR);
    case 'milpn': {
      let m = v.toUpperCase().replace(/\s+/g, '').replace(/[–—]/g, '-');
      if (m.startsWith('X')) m = `Х${m.slice(1)}`; // i18n-ignore: кириллическая буква номера
      return m.replace(/^(\p{L}{1,2})(\d+)$/u, '$1-$2');
    }
    case 'link':
      return v.replace(/\/+$/, '');
    case 'name':
      return normalizeName(v);
    case 'addr':
      return normalizeAddr(v);
    default:
      return v;
  }
}

const ADDR_PARTS = 6;

/**
 * Параметры запроса к шлюзу для вида поиска (_build_payload бота).
 * ФИО: «Иванов Иван Иванович 03.09.1980» → name1..name3 + day, month, year; недостающее — «*»;
 * уточнение «+адрес:Курган» → addrpart (и другой путь — rawSearchPath).
 * Адрес: первые шесть слов → addr1..addr6, недостающие — пустые.
 * Остальные виды — одно значение в параметре kind.param.
 */
export function searchParams(kind: SearchKind, raw: string): Record<string, string> {
  const value = normalizeQuery(kind.id, raw);
  if (kind.id === 'name') {
    const q = parseNameQuery(value);
    return {
      name1: q.names[0] ?? '*',
      name2: q.names[1] ?? '*',
      name3: q.names[2] ?? '*',
      day: q.date?.day ?? '*',
      month: q.date?.month ?? '*',
      year: q.date?.year ?? '*',
      ...(q.addr ? { addrpart: q.addr } : {}),
    };
  }
  if (kind.id === 'addr') {
    const parts = value.split(' ').filter(Boolean).slice(0, ADDR_PARTS);
    return Object.fromEntries(Array.from({ length: ADDR_PARTS }, (_, i) => [`addr${i + 1}`, parts[i] ?? '']));
  }
  return { [kind.param]: value };
}

const NAME_ADDR_PATH = rl('raw_search.bypartname_bday_addr');

/** Путь простого поиска: у ФИО с уточнением по адресу — свой эндпоинт шлюза. */
export function rawSearchPath(kind: SearchKind, raw: string): string {
  return kind.id === 'name' && parseNameQuery(raw).addr ? NAME_ADDR_PATH : kind.raw;
}

/** Украинский мобильный (+380…): бэкенд ищет только по номерам РФ (is_ukrainian_phone бота). */
export function isUkrainianPhone(raw: string): boolean {
  return /^\+?380\d{9}$/.test(raw.trim().replace(/[\s\-()]/g, ''));
}

// --- Форма ответа шлюза (service/ruleaks/model.go) ---

/** TLeakTuple: одна запись утечки, все поля — массивы строк. */
export type LeakTuple = {
  tuple: number;
  /** uuid сканов документов человека в хранилище scanstore (не атрибут: показываются картинками). */
  scans?: string[];
  /** uuid фотографий человека в хранилище photostore (показываются вместе со сканами). */
  photos?: string[];
  /** Значения, найденные дополнительным поиском вторым шагом по идентификаторам этой записи (не от шлюза). */
  step2?: Step2Value[];
} & Partial<Record<LeakField, string[]>>;

export interface LeakCard {
  leak: string;
  trusted?: boolean;
  tuples?: LeakTuple[];
}

/** TDataRow deep-поиска: параметр, значение и через какое значение найдено. */
export interface DeepRow {
  prm: string;
  val: string;
  val_id: number;
  link4: string;
  link4_id: number;
  /**
   * Запись утечки (tuple), в которой найдено значение; 0 — у самого запрошенного значения. Шлюз отдаёт с API 9
   * (1.39.0): в снимках старше поля нет.
   */
  tuple_id?: number;
  /**
   * Значение удалено пользователем из сохранённых для редактирования данных (не от шлюза). Строка остаётся:
   * на её val_id ссылаются «найдено через …» других строк.
   */
  removed?: boolean;
}

export const LEAK_FIELDS = {
  names: 'ФИО',
  bdays: 'Дата рождения',
  ddays: 'Дата смерти',
  pbnames: 'В тел. книгах',
  addrs: 'Адрес',
  inns: 'ИНН',
  snilss: 'СНИЛС',
  pasps: 'Паспорт',
  forpasps: 'Загранпаспорт',
  bsvids: 'Свид. о рождении',
  ogrnips: 'ОГРНИП',
  phones: 'Телефон',
  emails: 'Email',
  niks: 'Ник',
  tgids: 'Telegram ID',
  skypes: 'Skype',
  weblinks: 'Ссылка',
  milpns: 'Личный номер',
  milranks: 'Звание',
  milposs: 'Должность (воен.)',
  milunits: 'В/ч',
  works: 'Работа',
  positions: 'Должность',
  orgs: 'Организация',
  educs: 'Образование',
  plates: 'Госномер',
  vehicles: 'Транспорт',
  bankcards: 'Карта',
  geolocs: 'Геолокация',
  ips: 'IP',
  regdates: 'Дата регистрации',
  infos: 'Прочее',
} as const;

export type LeakField = keyof typeof LEAK_FIELDS;

/**
 * Имена атрибутов в строках глубокого поиска (DeepRow.prm, link4) → поля записи простого. Шлюз в простом поиске
 * раскладывает те же prm по этим полям (FillLeakCards); в глубоком отдаёт как есть. fb-id поля не имеет (в простом
 * поиске он превращается в ссылку) — остаётся со своим именем.
 */
export const DEEP_PRM_FIELDS: Record<string, LeakField> = {
  name: 'names',
  pbname: 'pbnames',
  phone: 'phones',
  addr: 'addrs',
  email: 'emails',
  'nik-name': 'niks',
  'tg-id': 'tgids',
  'birth-day': 'bdays',
  'death-day': 'ddays',
  passport: 'pasps',
  'for-pasp': 'forpasps',
  'b-day-svid': 'bsvids',
  snils: 'snilss',
  inn: 'inns',
  ogrnip: 'ogrnips',
  skype: 'skypes',
  'web-link': 'weblinks',
  info: 'infos',
  'ip-addr': 'ips',
  work: 'works',
  position: 'positions',
  org: 'orgs',
  educ: 'educs',
  plate: 'plates',
  vehicle: 'vehicles',
  'bank-card': 'bankcards',
  'geo-loc': 'geolocs',
  'mil-rank': 'milranks',
  'mil-unit': 'milunits',
  'mil-pos': 'milposs',
  'mil-pn': 'milpns',
  'reg-date': 'regdates',
};

/**
 * Поле записи для атрибута глубокого поиска: по нему — подпись, действия со значением, вид поиска и тип атрибута
 * в досье, как у простого поиска. Неизвестное имя (и уже поле записи) возвращается как есть.
 */
export const deepField = (prm: string): string => (Object.hasOwn(DEEP_PRM_FIELDS, prm) ? DEEP_PRM_FIELDS[prm]! : prm);

// --- Сохранённые для редактирования данные поиска: правки копии ответа (общие для сервера и страницы) ---

/**
 * Значение простого поиска в сохранённых данных: утечка по номеру в leaks, запись по tuple, поле и значение;
 * step2 — значение найдено вторым шагом (LeakTuple.step2).
 */
export interface SavedValueRef {
  leak: number;
  tuple: number;
  f: string;
  v: string;
  step2?: boolean;
}

/** В записи есть что показать: значения, найденное вторым шагом, сканы или фотографии. */
export const tupleLive = (t: LeakTuple): boolean =>
  !!t.step2?.length || !!t.scans?.length || !!t.photos?.length || (Object.keys(LEAK_FIELDS) as LeakField[]).some((f) => t[f]?.length);

/** В утечке остались непустые записи (после правок сохранённых данных может не остаться ни одной). */
export const leakLive = (card: LeakCard): boolean => !!card.tuples?.some(tupleLive);

/**
 * Убрать значения из утечек простого поиска. Опустевшие записи и утечки остаются на местах — на номера
 * утечек ссылаются следующие правки; при показе и выгрузке они пропускаются (tupleLive, leakLive).
 */
export function removeLeakValues(leaks: LeakCard[], refs: readonly SavedValueRef[]): LeakCard[] {
  return leaks.map((card, i) => {
    const mine = refs.filter((x) => x.leak === i);
    if (!mine.length) return card;
    return {
      ...card,
      tuples: card.tuples?.map((t) => {
        const del = mine.filter((x) => x.tuple === t.tuple);
        if (!del.length) return t;
        const out: LeakTuple = { ...t };
        for (const x of del) {
          if (x.step2) out.step2 = out.step2?.filter((s) => !(s.f === x.f && s.v === x.v));
          else if (Object.hasOwn(LEAK_FIELDS, x.f)) out[x.f as LeakField] = out[x.f as LeakField]?.filter((v) => v !== x.v);
        }
        return out;
      }),
    };
  });
}

/** Пометить строки глубокого поиска удалёнными (DeepRow.removed). */
export function removeDeepRows(rows: DeepRow[], valIds: readonly number[]): DeepRow[] {
  const ids = new Set(valIds);
  return rows.map((r) => (ids.has(r.val_id) ? { ...r, removed: true } : r));
}

/** Удалённое значение простого поиска с тем, что нужно для отмены: место в списке и (второй шаг) по чему найдено. */
export interface SavedValueRestore extends SavedValueRef {
  /** Каким по счёту значение стояло в своём поле записи (или в step2). */
  at: number;
  by?: string[];
}

/** Есть ли значение в ответе поиска (в той же утечке, записи и поле); для значения второго шага — по чему оно найдено. */
function originalValue(original: unknown, x: SavedValueRef): { by?: Step2Value['by'] } | null {
  const t = (original as { job?: { leaks?: LeakCard[] } } | null | undefined)?.job?.leaks?.[x.leak]?.tuples?.find((u) => u.tuple === x.tuple);
  if (!t || !Object.hasOwn(LEAK_FIELDS, x.f)) return null;
  if (x.step2) {
    const s = t.step2?.find((v) => v.f === x.f && v.v === x.v);
    return s ? { by: s.by } : null;
  }
  return t[x.f as LeakField]?.includes(x.v) ? {} : null;
}

/**
 * Отмена удаления: строки глубокого поиска снова живые, значения простого возвращаются на свои места.
 * original — исходный ответ поиска: с ним возвращается только то, что в нём было (сервер не верит запросу — копия
 * идёт в PDF и Excel как результат поиска), и «найдено по» берётся из него же.
 */
export function restoreSavedValues<T>(result: T, back: { valIds?: readonly number[]; values?: readonly SavedValueRestore[] }, original?: unknown): T {
  const res = result as { job?: { leaks?: LeakCard[]; rows?: DeepRow[] } } | null | undefined;
  if (!res?.job) return result;
  const job = { ...res.job };
  if (back.valIds?.length && job.rows) {
    const ids = new Set(back.valIds);
    job.rows = job.rows.map((r) => {
      if (!ids.has(r.val_id) || !r.removed) return r;
      const { removed: _removed, ...live } = r;
      return live;
    });
  }
  if (back.values?.length && job.leaks) {
    const refs = original === undefined
      ? back.values
      : back.values.flatMap((x) => {
          const was = originalValue(original, x);
          return was ? [{ ...x, by: was.by }] : [];
        });
    job.leaks = job.leaks.map((card, i) => {
      const mine = refs.filter((x) => x.leak === i);
      if (!mine.length) return card;
      return {
        ...card,
        tuples: card.tuples?.map((t) => {
          const add = mine.filter((x) => x.tuple === t.tuple);
          if (!add.length) return t;
          const out: LeakTuple = { ...t };
          // По возрастанию места: значения одной записи, удалённые одним ходом, встают в исходном порядке.
          for (const x of [...add].sort((a, b) => a.at - b.at)) {
            if (!Object.hasOwn(LEAK_FIELDS, x.f)) continue;
            const f = x.f as LeakField;
            if (x.step2) {
              const list = [...(out.step2 ?? [])];
              if (!list.some((s) => s.f === f && s.v === x.v)) list.splice(Math.min(x.at, list.length), 0, { f, v: x.v, by: (x.by ?? []) as Step2Value['by'] });
              out.step2 = list;
            } else {
              const list = [...(out[f] ?? [])];
              if (!list.includes(x.v)) list.splice(Math.min(x.at, list.length), 0, x.v);
              out[f] = list;
            }
          }
          return out;
        }),
      };
    });
  }
  return { ...res, job } as T;
}

/** Правка сохранённой копии ответа (result.job): удаление строк глубокого поиска и значений простого. */
export function removeSavedValues<T>(result: T, del: { valIds?: readonly number[]; values?: readonly SavedValueRef[] }): T {
  const res = result as { job?: { leaks?: LeakCard[]; rows?: DeepRow[] } } | null | undefined;
  if (!res?.job) return result;
  const job = { ...res.job };
  if (del.valIds?.length && job.rows) job.rows = removeDeepRows(job.rows, del.valIds);
  if (del.values?.length && job.leaks) job.leaks = removeLeakValues(job.leaks, del.values);
  return { ...res, job } as T;
}

/**
 * Значение geolocs: «широта, долгота» и необязательный радиус точности в метрах после @
 * («52.703019, 47.735252 @1000»). Без @ — как раньше, radiusM = null.
 */
export function parseGeoloc(raw: string): { coords: string; radiusM: number | null } {
  const m = raw.match(/^(.*?)\s*@\s*(\d+(?:[.,]\d+)?)\s*$/);
  if (!m) return { coords: raw.trim(), radiusM: null };
  return { coords: m[1]!.trim(), radiusM: Number(m[2]!.replace(',', '.')) };
}

/** Значение атрибута для показа: телефон с «+», геолокация с радиусом в скобках. */
export function attrDisplayValue(field: string, value: string): string {
  if ((field === 'phones' || field === 'phone') && /^\d/.test(value.trim())) return `+${value.trim()}`;
  if (field === 'geolocs') {
    const g = parseGeoloc(value);
    return g.radiusM === null ? g.coords : `${g.coords} (радиус ${g.radiusM}м)`;
  }
  return value;
}

/** Коды типов сканов DocScanSort (TYPE_CODES в docsplit.py) → подписи. */
export const SCAN_DOCTYPES: Record<string, string> = {
  passport: 'Паспорт',
  passport_reg: 'Паспорт · прописка',
  passport_other: 'Паспорт · разворот',
  snils: 'СНИЛС',
  inn: 'ИНН',
  driverlic: 'Водительское удостоверение',
  driverlic_back: 'ВУ · оборот',
  drivercard: 'Карта водителя',
  card: 'Карта',
  unknown: 'Документ',
};
export const scanDoctypeLabel = (t: string | undefined) => (t ? (Object.hasOwn(SCAN_DOCTYPES, t) ? SCAN_DOCTYPES[t]! : t) : 'Документ');

/** Значение атрибута для буфера обмена: у геолокации — только координаты, без радиуса. */
export function attrCopyValue(field: string, value: string): string {
  return field === 'geolocs' ? parseGeoloc(value).coords : value;
}

/** По какому виду поиска можно «провалиться» из поля результата. */
export const FIELD_TO_KIND: Partial<Record<LeakField, SearchKindId>> = {
  phones: 'phone',
  emails: 'email',
  inns: 'inn',
  snilss: 'snils',
  pasps: 'pasp',
  forpasps: 'fpasp',
  tgids: 'tgid',
  plates: 'plate',
  bankcards: 'card',
  ips: 'ip',
  milpns: 'milpn',
  bsvids: 'bsvid',
  weblinks: 'link',
  names: 'name',
};

// ---------- Дополнительный поиск вторым шагом ----------
// После обычного (raw) поиска по найденным атрибутам, которые с высокой вероятностью определяют человека,
// делаются ещё простые поиски; из их записей берутся только отмеченные пользователем атрибуты и добавляются в ту
// запись первого шага, где был найден идентификатор (LeakTuple.step2), с пометкой, по чему найдены. База утечки,
// где нашлось значение второго шага, не важна и не хранится.

/**
 * По каким найденным атрибутам может идти второй шаг (пользователь выбирает набор) и каким видом поиска.
 * ok — годится ли значение для поиска: v — нормализованное, raw — как в ответе (свидетельство проверяется до
 * нормализации: она переводит латинские X, C, M римской серии в кириллицу). По ОГРНИП у шлюза поиска нет.
 */
export const STEP2_SOURCES = [
  { field: 'inns', kind: 'inn', by: 'ИНН', ok: (v: string) => RE.inn.test(v) },
  { field: 'snilss', kind: 'snils', by: 'СНИЛС', ok: (v: string) => RE.snils.test(v) },
  { field: 'pasps', kind: 'pasp', by: 'паспорту', ok: (v: string) => RE.pasp.test(v) },
  { field: 'forpasps', kind: 'fpasp', by: 'загранпаспорту', ok: (v: string) => /^\d{9}$/.test(v) },
  { field: 'bsvids', kind: 'bsvid', by: 'свидетельству о рождении', ok: (v: string, raw: string) => RE.bsvid.test(v) || RE.bsvid.test(raw.trim()) },
  // Телефон: только мобильные РФ в нормализованном виде (79…), как у поиска бота; городские и +380 не годятся.
  { field: 'phones', kind: 'phone', by: 'телефону', ok: (v: string) => RE.phone.test(v) },
  { field: 'emails', kind: 'email', by: 'email', ok: (v: string) => RE.email.test(v) },
  { field: 'tgids', kind: 'tgid', by: 'Telegram ID', ok: (v: string) => RE.tgid.test(v) },
  { field: 'milpns', kind: 'milpn', by: 'личному номеру', ok: (v: string, raw: string) => RE.milpn.test(raw.trim()) || /^\p{L}{1,2}-\d{6}$/u.test(v) },
  { field: 'weblinks', kind: 'link', by: 'ссылке', ok: (v: string) => RE.link.test(v) || RE.linkBare.test(v) },
] as const satisfies readonly { field: LeakField; kind: SearchKindId; by: string; ok: (v: string, raw: string) => boolean }[];

export type Step2Kind = (typeof STEP2_SOURCES)[number]['kind'];
export const STEP2_KINDS: Step2Kind[] = STEP2_SOURCES.map((s) => s.kind);

/** Значение второго шага в записи первого: поле, значение и по каким её идентификаторам найдено. */
export interface Step2Value {
  /** Поле LEAK_FIELDS (сканы и фотографии второго шага дописываются прямо в scans и photos записи). */
  f: LeakField;
  v: string;
  by: SearchKindId[];
}

/** «найден по паспорту, ИНН» */
export function step2ByText(by: readonly string[]): string {
  return `найден по ${by.map((k) => STEP2_SOURCES.find((s) => s.kind === k)?.by ?? k).join(', ')}`;
}

/** Больше поисков второй шаг не делает: запросы к шлюзу идут не чаще раза в секунду. */
export const STEP2_MAX_SEARCHES = 30;

/** Ключ сканов документов среди атрибутов (фильтр результата, выбор для второго шага). */
export const SCANS_FIELD = 'scans';
/** Ключ фотографий человека там же. */
export const PHOTOS_FIELD = 'photos';
/** Картинки записи утечки: у каждой — своё хранилище (scanstore, photostore). */
export type LeakImageField = typeof SCANS_FIELD | typeof PHOTOS_FIELD;
/** Подписи картинок в фильтре атрибутов, окне выгрузки и отчётах. */
export const LEAK_IMAGE_LABELS: Record<LeakImageField, string> = { scans: 'Сканы документов', photos: 'Фотографии' };
export const isLeakImageField = (f: string): f is LeakImageField => f === SCANS_FIELD || f === PHOTOS_FIELD;

/** Что можно отобрать из записей второго шага: атрибуты записи, сканы документов и фотографии. */
export const STEP2_FIELDS: string[] = [...Object.keys(LEAK_FIELDS), SCANS_FIELD, PHOTOS_FIELD];

export interface Step2Query {
  kind: SearchKindId;
  value: string;
  state: 'pending' | 'done' | 'failed';
  error?: string;
  /** Сколько значений добавил этот поиск (по всем записям, где был идентификатор). */
  added?: number;
}

/** Ход и итог второго шага — в result.step2 снимка. */
export interface Step2Info {
  /** Отобранные атрибуты (STEP2_FIELDS). */
  fields: string[];
  queries: Step2Query[];
  /** Найдено идентификаторов сверх STEP2_MAX_SEARCHES — по ним не искали. */
  skipped: number;
}

/**
 * Поиски второго шага по записям первого: значения нормализуются как запрос, проверяются по маске вида поиска,
 * не повторяются и не совпадают с исходным запросом. kinds — выбранные пользователем виды (STEP2_KINDS).
 * Порядок — по кругу: по одному значению каждого вида, затем следующие, — чтобы при лимите STEP2_MAX_SEARCHES
 * в поиск попал каждый выбранный вид, а не только первый (у поиска по организации сотни ИНН).
 */
export function step2Queries(leaks: LeakCard[], first: { kind: string; value: string }, kinds: readonly string[] = STEP2_KINDS): { queries: Step2Query[]; skipped: number } {
  const seen = new Set<string>([`${first.kind}:${normalizeQuery(first.kind, first.value)}`]);
  const lists = STEP2_SOURCES.filter((src) => kinds.includes(src.kind)).map((src) => {
    const list: Step2Query[] = [];
    for (const card of leaks) for (const t of card.tuples ?? []) for (const raw of t[src.field] ?? []) {
      const value = normalizeQuery(src.kind, raw);
      const key = `${src.kind}:${value}`;
      if (!src.ok(value, raw) || seen.has(key)) continue;
      seen.add(key);
      list.push({ kind: src.kind, value, state: 'pending' });
    }
    return list;
  });
  const all: Step2Query[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) all.push(l[i]!);
  return { queries: all.slice(0, STEP2_MAX_SEARCHES), skipped: Math.max(0, all.length - STEP2_MAX_SEARCHES) };
}

/** Итог второго шага одной строкой: «12 из 12 поисков (ИНН, СНИЛС) · добавлено значений: 7 · ошибок: 1». */
export function step2Summary(info: Step2Info): string {
  const done = info.queries.filter((q) => q.state !== 'pending');
  if (!info.queries.length) return 'в результате нет значений, по которым искать';
  const labels = [...new Set(info.queries.map((q) => SEARCH_KINDS.find((k) => k.id === q.kind)?.label ?? q.kind))];
  const failed = done.filter((q) => q.state === 'failed').length;
  const added = done.reduce((n, q) => n + (q.added ?? 0), 0);
  return [
    `${done.length} из ${info.queries.length} поисков (${labels.join(', ')})`,
    `добавлено значений: ${added}`,
    failed ? `ошибок: ${failed}` : '',
    info.skipped ? `сверх лимита не искали: ${info.skipped}` : '',
  ].filter(Boolean).join(' · ');
}

// ======================================================================
// Разделы поиска (как разделы меню бота)
// ======================================================================

/** attr — /search и /deepsearch, tg — /tgsearch, fuzzy — /regsearch, geo — точка и радиус (в боте нет). */
export type SearchSection = 'attr' | 'tg' | 'fuzzy' | 'geo';
export const SEARCH_SECTIONS: SearchSection[] = ['attr', 'tg', 'fuzzy', 'geo'];

// ---------- Поиск личных страниц ----------

/** Имя пользователя для поиска страниц: без пробелов и символов, ломающих адрес (сайт подставляет его в URL). */
export const PAGES_USERNAME_MAX = 64;
export const PAGES_USERNAME_RE = /^[^\s/\\?#%&]+$/;
/** Строка запроса целиком (ник или почта): вмещает длинный e-mail. */
export const PAGES_QUERY_MAX = 254;
/** Простая проверка на e-mail: что-то, @, что-то, точка, что-то — без пробелов. */
export const PAGES_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Как понят запрос поиска личных страниц. */
export type PagesQueryKind = 'username' | 'email';

/** Ник из e-mail — часть до @, без суффикса +метка (user_name+spam@gmail.com → user_name). */
export function pagesNickFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  const plus = local.indexOf('+');
  return (plus > 0 ? local.slice(0, plus) : local).trim();
}

/** Разбор запроса: e-mail ищется и как почта, и по нику из части до @; иначе — только ник. */
export function parsePagesQuery(raw: string): { kind: PagesQueryKind; email: string | null; nick: string | null } {
  const q = raw.trim();
  if (PAGES_EMAIL_RE.test(q)) {
    const nick = pagesNickFromEmail(q);
    return { kind: 'email', email: q, nick: PAGES_USERNAME_RE.test(nick) ? nick : null };
  }
  return { kind: 'username', email: null, nick: q };
}

export const isPagesQuery = (s: string) => {
  const q = s.trim();
  return q.length > 0 && q.length <= PAGES_QUERY_MAX && (PAGES_EMAIL_RE.test(q) || PAGES_USERNAME_RE.test(q));
};

/** Как найдена страница: по нику или по e-mail. */
export type PageFoundBy = 'username' | 'email';

/** Проекты, чьи списки сайтов и логика проверки перенесены. */
export const SHERLOCK_URL = 'https://github.com/sherlock-project/sherlock';
export const HOLEHE_URL = 'https://github.com/megadose/holehe';
export const BLACKBIRD_URL = 'https://github.com/p1ngul1n0/blackbird';

// ---------- Поиск по геоданным ----------

/** Записи утечек с геолокациями в круге: lat, lon — градусы, radius — целые метры (шлюз: до 50 км). */
export const GEO_RADIUS_PATH = rl('raw_search.byloc_radius');
export const GEO_RADIUS_MAX_M = 50_000;
export const GEO_MODES = [{ id: 'radius', label: 'Точка и радиус' }] as const;

/** Запрос геопоиска в истории: «широта, долгота @радиус» — как значение geolocs (parseGeoloc). */
export function geoQuery(lat: number, lon: number, radiusM: number): string {
  return `${lat.toFixed(6)}, ${lon.toFixed(6)} @${radiusM}`;
}

// ---------- Поиск в Telegram (app/bot/handlers/tg_search.py) ----------

const tg = (p: string) => `/tgcmnts/v1/${p}`;

export interface TgMode {
  id: string;
  label: string;
  path: string;
  /** user — нужен пользователь (ID, @ник или телефон), text — выражение полнотекстового поиска, name — отображаемое имя. */
  input: 'user' | 'text' | 'name';
  /** Форма ответа: комментарии одного пользователя, многих, счётчики активности или список пользователей. */
  result: 'comments' | 'multi' | 'month' | 'week' | 'users';
  hint: string;
}

export const TG_MODES = [
  { id: 'comments', label: 'Комментарии', path: tg('comments.get'), input: 'user', result: 'comments', hint: 'Комментарии пользователя в группах и каналах' },
  // comments.likes отвечает как многопользовательский поиск: users[] — авторы сообщений, на которые реагировал
  // пользователь, у каждого сообщения с массивом likes (его реакции).
  { id: 'likes', label: 'Реакции', path: tg('comments.likes'), input: 'user', result: 'multi', hint: 'Реакции пользователя на чужие сообщения' },
  // Как и likes, шлюз отдаёт his_answers многопользовательским ответом (users[] по авторам сообщений).
  { id: 'his_answers', label: 'Ответы пользователя', path: tg('comments.his_answers'), input: 'user', result: 'multi', hint: 'Ответы пользователя на чужие сообщения' },
  { id: 'answers_to_him', label: 'Ответы пользователю', path: tg('comments.answers_to_him'), input: 'user', result: 'multi', hint: 'Кто и что отвечал пользователю' },
  { id: 'month_activity', label: 'Активность по месяцам', path: tg('comments.month_activity'), input: 'user', result: 'month', hint: 'Число комментариев по месяцам' },
  { id: 'week_activity', label: 'Активность по часам', path: tg('comments.week_activity'), input: 'user', result: 'week', hint: 'Распределение по дням недели и часам — помогает оценить часовой пояс и режим дня' },
  // Шлюз ищет через websearch_to_tsquery('russian', …) — синтаксис «как в поисковиках», не to_tsquery (см. tsquery.ts).
  { id: 'fulltext', label: 'Полнотекстовый поиск', path: tg('comments.fulltext_search'), input: 'text', result: 'multi', hint: 'Поиск по тексту комментариев: слова через пробел — все сразу, or — любое из, -слово — исключить, "фраза в кавычках" — слова подряд; окончания не важны' },
  // Отвечает сразу, без задачи; сервер добавляет найденных в FunStat (apps/server/src/search/tgNames.ts).
  { id: 'byname', label: 'Пользователи по имени', path: tg('search_ids.byname'), input: 'name', result: 'users', hint: 'Пользователи с таким отображаемым именем (не ником): имя нужно полностью, как в профиле, — регистр не важен, порядок слов важен' },
] as const satisfies readonly TgMode[];

export type TgModeId = (typeof TG_MODES)[number]['id'];
export const TG_MODE_IDS = TG_MODES.map((m) => m.id) as [TgModeId, ...TgModeId[]];
export const TG_BYNIK_PATH = tg('search_ids.bynik');
export const TG_BYNAME_PATH = tg('search_ids.byname');

export function findTgMode(id: string): TgMode | undefined {
  return TG_MODES.find((m) => m.id === id);
}

/** ID группы или канала («-100…», «-123…»): без минуса это был бы ID постороннего человека. */
export const isTgGroupId = (raw: string) => /^[-−–]\s*\d[\d\s]*$/.test(raw.trim());
export const TG_GROUP_ID_PROBLEM = 'Это ID группы или канала, а нужен ID пользователя';

/** Как в боте (_parse_identifier): Telegram ID, @ник или телефон (телефон → tgid через raw-поиск); ID групп — отказ. */
export function parseTgUser(raw: string): { kind: 'tgid' | 'nik' | 'phone'; value: string } | null {
  const v = raw.trim();
  if (isTgGroupId(v)) return null;
  const digits = v.replace(/[\s\-()+]/g, '');
  if (/^(\+7|8)/.test(v.replace(/\s/g, '')) && /^(7|8)\d{10}$/.test(digits)) return { kind: 'phone', value: `7${digits.slice(1)}` };
  if (/^\d{5,15}$/.test(digits)) return { kind: 'tgid', value: digits };
  const nik = v.replace(/^@/, '').replace(/^https?:\/\/t\.me\//i, '');
  if (/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(nik)) return { kind: 'nik', value: nik };
  return null;
}

/** Отображаемое имя для поиска: причина отказа или null. Имя из одних разделителей шлюз не ищет (nameSeparators). */
export function tgNameProblem(raw: string): string | null {
  return /[^\s().,#-]/.test(raw) ? null : 'Укажите отображаемое имя — в нём должны быть буквы, цифры или эмодзи';
}

/** Пользователь, найденный по отображаемому имени. */
export interface TgNamedUser {
  id: string;
  /** Имя, как оно записано в источниках; различаются — все. */
  names: string[];
  /** Ник без @ — его знает только FunStat. */
  nik?: string;
  bot?: boolean;
  /** Где найден: base — база шлюза. */
  in: ('base' | 'funstat')[];
}
/** Сколько нашёл источник; error — он не ответил: текст шлюза или код FUNSTAT_…. */
export interface TgNamesSource { found: number; truncated?: boolean; error?: string }
/** Снимок поиска «Пользователи по имени». funstat: null — годных токенов FunStat нет, он не опрашивался. */
export interface TgNamesResult {
  job: { users: TgNamedUser[]; sources: { base: TgNamesSource; funstat: TgNamesSource | null } };
}

/** TCmntsMsg / TCmntsGrp / TCmntsUser шлюза (service/tgcomments/model.go). */
export interface TgGroup { grp_id: number; name: string; url?: string; color?: number }
export interface TgComment {
  msg_id: number;
  r2msg_id: number;
  grp_id: number;
  usr_id: number;
  dt: string;
  url: string;
  text: string;
  r2text: string;
  likes?: { emoji: string; at: string }[];
}
/** Ключ комментария: msg_id уникален только внутри группы. */
export const tgCommentKey = (c: Pick<TgComment, 'grp_id' | 'msg_id'>) => `${c.grp_id}:${c.msg_id}`;
export interface TgUser { id: number; names?: string[]; niks?: string[] }

/**
 * Время сервиса Telegram-комментариев (UTC) — в ISO 8601: «ДД.ММ.ГГГГ ЧЧ:ММ:СС» (время сообщения)
 * или ISO без пояса (время реакции). Нераспознанное — null.
 */
export function tgTimeToIso(s: string | null | undefined): string | null {
  if (!s) return null;
  const ru = /^(\d{2})\.(\d{2})\.(\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (ru) return `${ru[3]}-${ru[2]}-${ru[1]}T${ru[4]}:${ru[5]}:${ru[6] ?? '00'}.000Z`;
  const isoNoTz = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s);
  const d = new Date(isoNoTz ? `${s}Z` : s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export interface TgUserMsgs { user?: TgUser; groups?: TgGroup[]; comments?: TgComment[] }
/** month_activity: {год: {месяц 1–12: число}} */
export type TgMonthActivity = Record<string, Record<string, number>>;
export const WEEK_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
/** week_activity: {год: {monday: [24 числа], …}} */
export type TgWeekActivity = Record<string, Partial<Record<(typeof WEEK_DAYS)[number], number[]>>>;

// ---------- Нечёткий поиск (app/bot/handlers/regex_search.py) ----------

export interface FuzzyMode {
  id: string;
  label: string;
  path: string;
  param: string;
  placeholder: string;
  hint: string;
}

export const FUZZY_MODES = [
  {
    id: 'email', label: 'Маска email', path: rl('regexp_search.emails'), param: 'emailmask', placeholder: 'nero??@mail.ru',
    hint: '? — один любой символ, * — любая последовательность. Примеры: nero??@mail.ru · nero01@*.ru · nero??@*',
  },
  {
    id: 'plate', label: 'Маска госномера', path: rl('regexp_search.plates'), param: 'platemask', placeholder: '?07?АУ??',
    hint: '? — неизвестный символ, * — любая последовательность. Можно уточнить маркой авто: ?07?АУ?? + BMW',
  },
] as const satisfies readonly FuzzyMode[];

export type FuzzyModeId = (typeof FUZZY_MODES)[number]['id'];
export const FUZZY_MODE_IDS = FUZZY_MODES.map((m) => m.id) as [FuzzyModeId, ...FuzzyModeId[]];

export function findFuzzyMode(id: string): FuzzyMode | undefined {
  return FUZZY_MODES.find((m) => m.id === id);
}

/** Латиница → кириллица в госномере, как в боте (_LATIN_TO_CYRILLIC). */
export function normalizePlateMask(mask: string): string {
  const map: Record<string, string> = { A: 'А', B: 'В', E: 'Е', K: 'К', M: 'М', H: 'Н', O: 'О', P: 'Р', C: 'С', T: 'Т', Y: 'У', X: 'Х' }; // i18n-ignore: таблица букв
  return mask.toUpperCase().replace(/\s+/g, '').replace(/[ABEKMHOPCTYX]/g, (c) => map[c] ?? c);
}

/** Проверка маски, как checkGlobMask шлюза: с * нужна серия из 3+ букв/цифр подряд. */
export function checkMask(mask: string): string | null {
  if (!mask.trim()) return 'Пустая маска';
  if (mask.includes('*') && !/[\p{L}\p{N}]{3,}/u.test(mask)) return 'С «*» в маске нужна серия минимум из 3 букв или цифр подряд';
  if (!mask.includes('*') && (mask.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 3) return 'Нужно минимум 3 известных символа';
  return null;
}

/** TRegExpSearchMatch шлюза. */
export interface FuzzyMatch {
  match: string;
  names?: string[];
  addrs?: string[];
  milpns?: string[];
  milranks?: string[];
  milposs?: string[];
  milunits?: string[];
  vehicles?: string[];
  infos?: string[];
}
