import { readFileSync } from 'node:fs';
import { z } from 'zod';

// Сайты для проверки регистрации по e-mail. Основа — манифест проекта blackbird (email-data.json,
// обновляется npm run pages-email-update), к нему добавлены проверки в стиле holehe (EXTRA ниже).
// Идея обоих проектов одна: дёрнуть форму регистрации / восстановления пароля сайта с адресом и по
// ответу понять, занят ли e-mail. Описание сайта (как в blackbird):
//   uriCheck  — что запросить ({account} — адрес или его преобразование inputOp);
//   method/data/headers — особенности запроса (data — тело POST, {account} внутри тоже подставляется);
//   eCode + eString — «e-mail занят»: такой код ответа (0 — любой) и такая строка в теле;
//   mCode + mString — «свободен»: такой код ответа или такая строка в теле;
//   inputOp   — преобразование адреса перед подстановкой (sha256 — например, Gravatar);
//   preCheck  — сначала сходить за cookie и подставить её значение в заголовки (плейсхолдер {<cookieName>_value}).

/** Описание почтового сайта в нашем виде. */
export interface EmailSite {
  name: string;
  urlMain: string;
  method: 'GET' | 'POST';
  uriCheck: string;
  data: string | null;
  headers: Record<string, string>;
  eCode: number;
  eString: string;
  mCode: number | null;
  mString: string | null;
  /** Для сайта без mCode / mString: строка, по которой виден настоящий ответ формы («не занят»), а не отказ сайта. */
  freeString?: string;
  inputOp: 'sha256' | null;
  preCheck: { url: string; cookieName: string } | null;
  nsfw: boolean;
  /**
   * Проба с побочным действием: отправляет настоящую форму регистрации (с паролем) или запускает восстановление —
   * сайт может завести учётку на адрес цели или написать ей. По умолчанию такие не выполняются ([pages-search]
   * side-effect-probes).
   */
  sideEffect: boolean;
}

/** Регистрация или восстановление: в теле есть пароль либо адрес запроса похож на форму регистрации/сброса. */
function isSideEffect(method: 'GET' | 'POST', uriCheck: string, data: string | null): boolean {
  if (method !== 'POST') return false;
  if (data && /"pass(word)?"\s*:|(^|&)pass(word)?=/i.test(data)) return true;
  return /regist|sign-?up|password\/(restore|reset|recover)|recover/i.test(uriCheck);
}

// --- Формат blackbird email-data.json (как лежит в файле, без изменений) ---

const PreCheck = z.object({ endpoint: z.string(), cookie_name: z.string() }).loose();

const RawEmailSite = z.looseObject({
  name: z.string().min(1),
  uri_check: z.string().min(1),
  method: z.enum(['GET', 'POST']).default('GET'),
  data: z.string().nullable().optional(),
  headers: z.record(z.string(), z.string()).nullable().optional(),
  e_code: z.number().int(),
  e_string: z.string(),
  m_code: z.number().int().nullable().optional(),
  m_string: z.string().nullable().optional(),
  input_operation: z.string().nullable().optional(),
  pre_check: PreCheck.nullable().optional(),
  cat: z.string().nullable().optional(),
});

function fromRaw(r: z.infer<typeof RawEmailSite>): EmailSite {
  const op = r.input_operation === 'hash-sha256' ? 'sha256' : null;
  if (r.input_operation && !op) throw new Error(`неизвестная операция input_operation: ${r.input_operation}`);
  return {
    name: r.name,
    urlMain: new URL(r.uri_check).origin,
    method: r.method,
    uriCheck: r.uri_check,
    data: r.data ?? null,
    headers: r.headers ?? {},
    eCode: r.e_code,
    eString: r.e_string,
    mCode: r.m_code ?? null,
    mString: r.m_string ?? null,
    inputOp: op,
    preCheck: r.pre_check ? { url: r.pre_check.endpoint, cookieName: r.pre_check.cookie_name } : null,
    nsfw: r.cat === 'xx NSFW xx',
    sideEffect: isSideEffect(r.method, r.uri_check, r.data ?? null),
  };
}

/** Разбирает манифест blackbird (объект с массивом sites). */
export function parseEmailSites(json: unknown): EmailSite[] {
  const doc = z.object({ sites: z.array(RawEmailSite) }).parse(json);
  return doc.sites.map(fromRaw);
}

export const EMAIL_SITES_FILE = new URL('./email-sites.json', import.meta.url);

// Проверки в стиле holehe, которых нет в манифесте blackbird. holehe — это ~120 отдельных модулей;
// сюда перенесены те, что выражаются тем же декларативным описанием и интересны для русскоязычного поиска.
// mail.ru: восстановление пароля отвечает JSON «status: 200», когда адрес зарегистрирован.
const EXTRA: EmailSite[] = [
  {
    name: 'Mail.ru',
    urlMain: 'https://mail.ru',
    method: 'POST',
    uriCheck: 'https://account.mail.ru/api/v1/user/password/restore',
    data: 'email={account}&htmlencoded=false',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Origin: 'https://account.mail.ru',
      Referer: 'https://account.mail.ru/recovery',
      'X-Requested-With': 'XMLHttpRequest',
    },
    eCode: 200,
    eString: '"status":200',
    mCode: null,
    mString: null,
    freeString: '"status":40', // 400 / 404 в теле — такого адреса нет
    inputOp: null,
    preCheck: null,
    nsfw: false,
    // Первый шаг восстановления только перечисляет доступные способы; писем и SMS он не шлёт (так работает holehe,
    // который заявляет, что цель не оповещается).
    sideEffect: false,
  },
  // Instagram — модуль social/instagram MOSINT (и holehe): cookie csrftoken со страницы регистрации, затем проверка
  // формы регистрации web_create_ajax/attempt — «попытка» только проверяет поля (учётка не создаётся, пароля нет)
  // и отвечает ошибкой email_is_taken, если адрес занят. Twitter и Spotify из MOSINT уже есть в манифесте blackbird.
  {
    name: 'Instagram',
    urlMain: 'https://www.instagram.com',
    method: 'POST',
    uriCheck: 'https://www.instagram.com/api/v1/web/accounts/web_create_ajax/attempt/',
    data: 'email={account}&first_name=&username=&opt_into_one_tap=false',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-CSRFToken': '{csrftoken_value}',
      Cookie: 'csrftoken={csrftoken_value}',
      'X-Requested-With': 'XMLHttpRequest',
      'X-IG-App-ID': '936619743392459',
      Origin: 'https://www.instagram.com',
      Referer: 'https://www.instagram.com/accounts/emailsignup/',
    },
    eCode: 0,
    eString: 'email_is_taken',
    mCode: null,
    mString: null,
    freeString: '"account_created"', // форма разобрана, а жалобы на адрес нет
    inputOp: null,
    preCheck: { url: 'https://www.instagram.com/accounts/emailsignup/', cookieName: 'csrftoken' },
    nsfw: false,
    sideEffect: false,
  },
];

let cache: EmailSite[] | null = null;

/**
 * Почтовые сайты: манифест blackbird + проверки holehe (EXTRA). Пробы с побочным действием (регистрация,
 * восстановление) — только при includeSideEffects ([pages-search] side-effect-probes = true).
 */
export function allEmailSites(includeSideEffects = false): EmailSite[] {
  cache ??= [...parseEmailSites(JSON.parse(readFileSync(EMAIL_SITES_FILE, 'utf8'))), ...EXTRA]
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return includeSideEffects ? cache : cache.filter((s) => !s.sideEffect);
}
