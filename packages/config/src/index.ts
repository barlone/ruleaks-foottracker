import { validPasswordHash } from './password.ts';
export { verifyPassword } from './password.ts';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parse } from 'ini';
import { z } from 'zod';

export { getIniValue, setIniValue } from './ini-edit.ts';

// Конфигурация d.s. Stalker: config.ini в корне репозитория (шаблон — config.example.ini).
// Любой ключ переопределяется переменной окружения FT_<СЕКЦИЯ>_<КЛЮЧ>,
// например [project-db] password → FT_PROJECT_DB_PASSWORD. Путь к файлу — FT_CONFIG.

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max).default(def);
// ini превращает true/false в boolean, поэтому строки и флаги приводим явно.
const str = (def = '') => z.preprocess((v) => (v === undefined || v === null ? v : String(v)), z.string().trim().default(def));
const bool = (def: boolean) =>
  z.preprocess(
    (v) => (typeof v === 'string' ? ['true', 'yes', 'on', '1'].includes(v.trim().toLowerCase()) ? true : ['false', 'no', 'off', '0', ''].includes(v.trim().toLowerCase()) ? false : v : v),
    z.boolean().default(def),
  );

/** Имена подсетей, которые понимает trustProxy Fastify (proxy-addr). */
const PROXY_NAMES = ['loopback', 'linklocal', 'uniquelocal'];
function proxyEntryOk(entry: string) {
  if (PROXY_NAMES.includes(entry)) return true;
  const [ip, bits, ...extra] = entry.split('/');
  const family = isIP(ip!);
  return !!family && !extra.length && (bits === undefined ||
    (/^[1-9]\d{0,2}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128)));
}

/**
 * [server] trust-proxy → Fastify trustProxy: false; список адресов и подсетей прокси через запятую — каким доверять;
 * true — доверять всем (отклоняется при проверке профиля публикации). Числа прокси нет: Fastify 5.12
 * молча считает число «никому не доверять», поэтому «1»/«2» здесь — ошибка конфигурации, а не true.
 */
const trustProxy = z.preprocess(
  (v) => {
    if (v === undefined || v === null || typeof v === 'boolean') return v;
    const s = String(v).trim();
    const low = s.toLowerCase();
    if (['true', 'yes', 'on'].includes(low)) return true;
    if (['false', 'no', 'off', '0', ''].includes(low)) return false;
    return s.split(',').map((e) => e.trim()).filter(Boolean).join(',');
  },
  z.union([
    z.boolean(),
    z.string().refine((s) => s.split(',').every(proxyEntryOk), 'false или адреса/подсети прокси через запятую (127.0.0.1, 10.0.0.0/8, loopback)'),
  ]).default(false),
);
const sslmode = z.enum(['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full']).optional();

const DbSection = z.object({
  /** false — вместо базы используются данные в памяти (демо). */
  enabled: bool(false),
  host: str(),
  port: int(5432, 1, 65535),
  database: str(),
  user: str(),
  password: str(),
  /** Семантика libpq, как PG_SSLMODE у бота. */
  sslmode,
  'sslrootcert': str(),
  'pool-max': int(10, 1, 200),
  'connect-timeout-sec': int(3, 1, 60),
});

/**
 * Способ входа: internal — пользователи и токены в базе сайта, вход по ссылке из бота dsStalker-bot;
 * none — без входа, password-sha256 — по паролю.
 */
export const AUTH_MODES = ['none', 'password-sha256', 'internal'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

/** Публичный Nominatim (OpenStreetMap) — адрес точки Wi-Fi по умолчанию; для продакшена лучше свой экземпляр. */
export const NOMINATIM_PUBLIC = 'https://nominatim.openstreetmap.org';

/** Подложка карты поиска по геоданным. */
export const GEO_TILES = ['raster', 'pmtiles'] as const;

/** Секции файла. Отдельно от Schema — по ним проверяются неизвестные ключи и env-переопределения. */
const SECTIONS = {
  config: z.object({
    auth: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(AUTH_MODES).default('internal')),
    /** scrypt-хеш пароля (auth = password-sha256). */
    'password-sha256': str(),
    /** Соло-режим (none / password-sha256): Telegram ID и имя единственного пользователя сайта. */
    'user-tg-id': str('0'),
    'user-name': str('Следопыт'),
    /** dev-вход (auth = internal, [server] dev-login на localhost): кнопка «Войти как …» с этим Telegram ID. */
    'dev-quick-login-tg-id': str(),
    /** Раздел «Поиск по геоданным» (карта — секция [geo-search]). */
    'geo-search': bool(false),
    /** Раздел «Поиск личных страниц» (сервер опрашивает сайты из манифеста Sherlock; секция [pages-search]). */
    'pages-search': bool(true),
    /** Раздел «Поиск по VK» (люди — users.search); виден, пока в пуле есть живые токены API VK. */
    'vk-search': bool(true),
    /** Раздел «Поиск по Google» (перенос GHunt; аккаунт Google для запросов — секция [google-search]). */
    'google-search': bool(false),
    /** Раздел «Поиск по Email» (GHunt + MOSINT; ключи сервисов — секция [email-search]). */
    'email-search': bool(true),
    /**
     * Служба архивации страниц (RuLeaks.ArchiveBox — PDF и веб-архив WACZ ссылок досье; секция [site-archive]).
     * false — службы нет: кнопок архивации в досье не видно.
     */
    'site-archive': bool(false),
    /**
     * Внешние воркеры длительных заданий (служба dsStalkerWorker на серверах и компьютерах пользователей; секция
     * [workers]). false — маршрутов /worker/v1 нет, задания исполняет только сам сервер.
     */
    workers: bool(false),
  }),
  server: z.object({
    host: str('127.0.0.1'),
    port: int(3001, 1, 65535),
    'cookie-secret': str(),
    /** Вход без бота по Telegram ID пользователя (пока бот не умеет подтверждать вход). Только на localhost. */
    'dev-login': bool(false),
    'session-ttl-days': int(30, 1, 365),
    /** Сервер за обратным прокси (nginx, Cloudflare): каким прокси верить в X-Forwarded-For (см. trustProxy). */
    'trust-proxy': trustProxy,
    /** Флаг Secure у cookie. false — только для входа по голому http не с localhost (браузеры принимают Secure на http://localhost). */
    'secure-cookie': bool(true),
  }),
  telegram: z.object({
    'bot-username': str('ruleaks_bot'),
    /** Общий с ботом секрет подписи ссылок входа (HMAC-SHA256); пусто — вход по ссылке выключен. */
    'login-secret': str(),
    /** Сколько живёт ссылка входа от бота. */
    'login-link-ttl-sec': int(180, 30, 3600),
    /**
     * Адрес сайта для кнопок в уведомлениях бота (https://dsstalker.online): «Открыть» под сообщением о выданном
     * доступе. Пусто — уведомления уходят без кнопки.
     */
    'site-url': str(),
  }),
  'project-db': DbSection.extend({ database: str('ruleaksfoottracker'), user: str('ruleaksfoottracker') }),
  api: z.object({
    /** false — имитация шлюза с вымышленными данными. */
    enabled: bool(false),
    'base-url': str('https://api.dsstalker.online'),
    /** Шлюз пропускает с одного токена не чаще одного запроса за это время ([limits] min-msec-between-reqs). */
    'min-interval-ms': int(1000, 0, 60_000),
    'timeout-sec': int(30, 1, 600),
    'poll-interval-ms': int(1500, 200, 60_000),
    'job-timeout-sec': int(300, 10, 3600),
    /** UUID-токен шлюза для соло-режима (auth = none / password-sha256); при internal у каждого пользователя свой токен из базы сайта. */
    token: str(),
  }),
  'geo-search': z.object({
    /** raster — публичные растровые тайлы (только для разработки); pmtiles — свои векторные тайлы Protomaps. */
    tiles: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(GEO_TILES).default('raster')),
    'raster-url': str('https://tile.openstreetmap.org/{z}/{x}/{y}.png'),
    'raster-attribution': str('© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>'),
    /** Путь к файлу .pmtiles (сервер раздаёт его по /geo/tiles.pmtiles) или https-адрес (браузер ходит туда сам). */
    pmtiles: str(),
    /** Каталог basemaps-assets (fonts/, sprites/) — раздаётся по /geo/assets/ — или https-адрес. */
    assets: str(),
    /** Язык подписей на векторной карте. */
    lang: str('ru'),
    'max-zoom': int(17, 1, 22),
  }),
  'scanstore-api': z.object({
    /** false — сканы документов из результатов поиска не показываются. */
    enabled: bool(false),
    url: str(),
    /** api_token хранилища (Authorization: Bearer); в браузер не уходит. */
    token: str(),
    'timeout-sec': int(30, 1, 600),
  }),
  'photostore-api': z.object({
    /** false — фотографии из результатов поиска не показываются. */
    enabled: bool(false),
    url: str(),
    /** api_token хранилища (Authorization: Bearer); в браузер не уходит. */
    token: str(),
    'timeout-sec': int(30, 1, 600),
  }),
  workers: z.object({
    /**
     * Адрес шлюза, по которому к нему ходят воркеры (они работают вне сервера сайта). Пусто — [api] base-url;
     * задаётся, когда сайт ходит к шлюзу по внутреннему адресу.
     */
    'gateway-url': str(),
    /**
     * Как воркеры попадают на сайт: https — на /worker/v1 публичного адреса (как раньше); wireguard — только через
     * туннель: WireGuard через UDP-ретранслятор к интерфейсу wgw сервера (dsStalkerWorker, docs/wireguard.md).
     */
    transport: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['https', 'wireguard']).default('https')),
    /** Подсеть интерфейса wgw (/16): x.y.0.1 — сайт, x.y.1.0–x.y.254.255 — воркеры, x.y.255.1–254 — ключи входа приглашений. */
    'wg-subnet': str('10.78.0.0/16'),
    /** Порт API воркеров на адресе сайта в туннеле. */
    'wg-api-port': int(8090, 1, 65535),
    /** Открытый ключ wgw (/etc/wireguard/wgw.pub) — уходит в приглашение. */
    'wg-public-key': str(),
    /** Ретрансляторы для воркеров, host:port через запятую (UDP). */
    relays: str(),
    /** Файл пиров wgw: пишет сайт, применяет root-юнит dsstalker-wgw-sync. Пусто — файла нет (разработка). */
    'wg-peers-file': str(),
    /**
     * Папка с установщиками dsStalkerWorker (dsStalkerWorker_Install_win_x64.exe …, имена — WORKER_BUILDS в @ft/shared): их
     * скачивают из окна «Воркеры». Пусто — скачивать нечего. Файлы кладёт администратор сервера.
     */
    'downloads-dir': str(),
  }),
  'vk-api': z.object({
    /** Адрес API VK. Меняется, только если сервер ходит к VK через свой прокси-адрес (с сервера VK может быть закрыт). */
    'api-url': str('https://api.vk.com'),
    'timeout-sec': int(10, 1, 120),
    /**
     * Наименьший интервал между запросами одним токеном. Лимит VK для токена пользователя — 3 запроса в секунду
     * (334 мс); по умолчанию запас — 2 в секунду.
     */
    'min-interval-ms': int(500, 334, 60_000),
  }),
  'funstat-api': z.object({
    /** Адрес API FunStat. С каждым запросом туда уходит JWT, поэтому — https. */
    'api-url': str('https://funstat.info'),
    'timeout-sec': int(30, 1, 120),
  }),
  'pages-search': z.object({
    /** Сколько ждать ответа одного сайта. */
    'timeout-sec': int(15, 1, 120),
    /** Сколько сайтов опрашивать одновременно в одном поиске. */
    concurrency: int(20, 1, 100),
    /** Выполнять и пробы по e-mail с побочным действием (настоящая регистрация / восстановление пароля на сайте). */
    'side-effect-probes': bool(false),
  }),
  'google-search': z.object({
    /** Мастер-токен Android (aas_et/…) служебного аккаунта Google: npm run google-login. Пусто — имитация. */
    'master-token': str(),
    /** Сколько ждать ответа одного запроса к Google. */
    'timeout-sec': int(20, 1, 120),
    /** Пауза между поисками: Google блокирует аккаунт и адрес сервера за частые запросы. */
    'min-interval-sec': int(3, 0, 600),
    /** Сервис обратного геокодирования (API Nominatim) для адреса точки Wi-Fi; пусто — адрес не определяется. */
    'reverse-geocode': str(NOMINATIM_PUBLIC),
  }),
  'email-search': z.object({
    /** Сколько ждать ответа одного внешнего сервиса. */
    'timeout-sec': int(20, 1, 120),
    /** Аккаунт Google по адресу (ghunt email) — от служебного аккаунта [google-search]; без мастер-токена — имитация. */
    google: bool(true),
    /** Регистрации на сайтах по адресу (blackbird, holehe, MOSINT) — настройки опроса из [pages-search]. */
    sites: bool(true),
    /** Геолокация серверов домена через ipapi.co (туда уходят IP-адреса домена). */
    'ip-geo': bool(true),
    /** Регистрация домена через RDAP (rdap.org). */
    rdap: bool(true),
    /** Дампы текстов psbdmp.ws (туда уходит адрес). Выключено: домен сервиса не разрешается (ноябрь 2026). */
    pastes: bool(false),
    /** Упоминания адреса в вебе: выдача DuckDuckGo (туда уходит адрес). */
    'web-mentions': bool(true),
    /**
     * Существует ли ящик: вопрос почтовому серверу домена по SMTP (порт 25, до RCPT TO, письмо не отправляется).
     * Выключено: нужен открытый исходящий порт 25, а сервер адресата видит соединение с нашего IP.
     */
    'smtp-check': bool(false),
    /** Имя в EHLO — должно совпадать с обратной DNS-записью (PTR) IP сервера; пусто — имя хоста машины. */
    'smtp-helo': str(),
    /** Адрес в MAIL FROM (домен, чей SPF разрешает IP сервера); пусто — пустой отправитель <>. */
    'smtp-from': str(),
    /** Ключи сервисов: пусто — часть отчёта не собирается. */
    'hibp-key': str(),
    /** Ключ RapidAPI с подпиской на BreachDirectory. */
    'breachdirectory-key': str(),
    'intelx-key': str(),
    /** API Intelligence X: бесплатный ключ — free.intelx.io, платный — 2.intelx.io. */
    'intelx-url': str('https://free.intelx.io'),
    'emailrep-key': str(),
    'hunter-key': str(),
  }),
  'site-archive': z.object({
    /** REST API службы (RuLeaks.ArchiveBox, слушает только loopback того же LXC). */
    'api-url': str('http://127.0.0.1:5797'),
    /** Токен API (X-ArchiveBox-API-Key). Пусто — имитация: вымышленные файлы, служба не нужна. */
    'api-key': str(),
    /** Сколько ждать ответа одного запроса к API. */
    'timeout-sec': int(30, 1, 600),
    /** Сколько ждать готовности архива; дольше — задание считается неудавшимся, crawl удаляется. */
    'job-timeout-sec': int(900, 60, 7200),
    /** Как часто спрашивать службу о готовности. */
    'poll-interval-sec': int(3, 1, 60),
    /** Сколько готовые файлы ждут скачивания; потом crawl удаляется из службы. */
    'keep-min': int(60, 5, 1440),
    /**
     * Плеер веб-архивов WACZ на своём поддомене (https://waczplayer.<домен>, без пути) — страница apps/waczplayer/public,
     * на проде её отдаёт nginx (deploy/nginx/waczplayer.conf.example). Пусто — кнопки «Просмотр» нет, WACZ только скачать.
     */
    'player-url': str(),
    /**
     * Для разработки: сервер сам поднимает плеер на 127.0.0.1:<порт> (как nginx на проде); тогда player-url —
     * http://localhost:<порт>. 0 — не поднимать (прод).
     */
    'player-port': int(0, 0, 65535),
    /** Сколько живёт ссылка на просмотр архива (токен в адресе плеера). */
    'player-link-min': int(120, 5, 1440),
  }),
  /**
   * Хранилище файлов пользователей на самом сервере: архивы страниц, а в будущем — медиафайлы досье больше лимита
   * встраивания и другие файлы пользователя. Место считается по квотам («Настройки» → «Хранилище архивов»).
   */
  userstorage: z.object({
    /** Каталог хранилища (абсолютный путь; лучше отдельный том). Пусто — хранения на сервере нет. */
    'store-dir': str(),
  }),
  'google-drive': z.object({
    /**
     * OAuth-клиент «Веб-приложение» проекта Google Cloud (Drive API включён, доступ drive.file). Пусто — имитация:
     * «Диск» в памяти сервера, архивы пропадают при перезапуске.
     */
    'client-id': str(),
    'client-secret': str(),
    /** Адрес возврата из Google, тот же, что в настройках клиента: https://<сайт>/site-archive/google/callback. */
    'redirect-url': str(),
    /** Секрет шифрования refresh-токенов пользователей в БД (не короче 32 символов). */
    'token-secret': str(),
    /** Папка приложения на Диске пользователя; в ней — по папке на досье. */
    'folder-name': str('RuLeaks.Следопыт — архивы'),
    'timeout-sec': int(30, 1, 600),
    /** Загрузка одного файла архива (видеозаписи страниц бывают большими). */
    'upload-timeout-sec': int(900, 30, 7200),
  }),
  /**
   * Алертинг: ошибки сервера уходят через бот blind-postman. Ключи названы как в API-шлюзе (у него та же секция),
   * поэтому с подчёркиванием. Секции нет — ничего не отправляется; секция с неверным значением останавливает запуск.
   */
  alerting: z.object({
    type: str(),
    api_url: str(),
    api_token: str(),
    send_to_user_alias: str(),
    send_to_group_alias: str(),
  }),
};

const Schema = z.object({
  config: SECTIONS.config.prefault({}),
  server: SECTIONS.server.prefault({}),
  telegram: SECTIONS.telegram.prefault({}),
  'project-db': SECTIONS['project-db'].prefault({}),
  api: SECTIONS.api.prefault({}),
  'geo-search': SECTIONS['geo-search'].prefault({}),
  'scanstore-api': SECTIONS['scanstore-api'].prefault({}),
  'photostore-api': SECTIONS['photostore-api'].prefault({}),
  workers: SECTIONS.workers.prefault({}),
  'vk-api': SECTIONS['vk-api'].prefault({}),
  'funstat-api': SECTIONS['funstat-api'].prefault({}),
  'pages-search': SECTIONS['pages-search'].prefault({}),
  'google-search': SECTIONS['google-search'].prefault({}),
  'email-search': SECTIONS['email-search'].prefault({}),
  'site-archive': SECTIONS['site-archive'].prefault({}),
  userstorage: SECTIONS.userstorage.prefault({}),
  'google-drive': SECTIONS['google-drive'].prefault({}),
  alerting: SECTIONS.alerting.prefault({}),
});

type Raw = z.infer<typeof Schema>;
type RawDb = z.infer<typeof DbSection>;

export interface DbConfig {
  enabled: boolean;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslmode: NonNullable<RawDb['sslmode']>;
  sslrootcert?: string;
  poolMax: number;
  connectTimeoutSec: number;
}

/** Туннель воркеров (transport = wireguard). Адреса — IPv4 строкой. */
export interface WorkersWg {
  /** Первые два октета подсети /16, например «10.78». */
  prefix: string;
  /** Адрес сайта в туннеле (<prefix>.0.1) — на нём слушает API воркеров. */
  siteAddress: string;
  apiPort: number;
  publicKey: string;
  relays: string[];
  peersFile: string;
}

export interface AppConfig {
  /** Откуда прочитан конфиг (null — файла нет, всё по умолчанию). */
  file: string | null;
  /** Вход. Соло-режим (none / password-sha256) — один пользователь user, подписка не проверяется. */
  auth: {
    mode: AuthMode;
    /** scrypt-хеш пароля (только password-sha256). */
    passwordSha256: string;
    user: { tgId: string; displayName: string };
    /** Telegram ID для кнопки быстрого dev-входа (internal + dev-login); '' — кнопки нет. В бандл не попадает: отдаётся сервером. */
    devQuickLoginTgId: string;
  };
  server: {
    host: string;
    port: number;
    cookieSecret: string;
    /** Сервер слушает только локальный интерфейс (dev-login разрешён). За nginx на том же хосте — тоже true. */
    loopback: boolean;
    /** Cookie с флагом Secure (по умолчанию да: прод — за HTTPS, а http://localhost браузеры считают безопасным). */
    secureCookie: boolean;
    devLogin: boolean;
    sessionTtlMs: number;
    /** Fastify trustProxy: false, список адресов/подсетей прокси или true (доверять всем). */
    trustProxy: boolean | string;
  };
  /** Бот: имя для ссылок, секрет подписи ссылок входа (общий с ботом) и срок их жизни. */
  telegram: {
    botUsername: string; loginSecret: string; loginLinkTtlMs: number;
    /** Адрес сайта без «/» в конце для кнопок в уведомлениях бота ('' — без кнопок). Только https. */
    siteUrl: string;
  };
  /** База сайта: пользователи, токены, досье, расследования, медиа, сессии. */
  projectDb: DbConfig;
  /** dsstalker-api-gate. */
  api: { enabled: boolean; baseUrl: string; token: string; timeoutMs: number; minIntervalMs: number; pollIntervalMs: number; jobTimeoutMs: number };
  /** Поиск по геоданным и подложка его карты. pmtiles / assets — путь на сервере или https-адрес. */
  geo: {
    enabled: boolean;
    tiles: (typeof GEO_TILES)[number];
    rasterUrl: string;
    rasterAttribution: string;
    pmtiles: string;
    assets: string;
    lang: string;
    maxZoom: number;
  };
  /** scanstore-api-gate: картинки сканов документов (ключ scans в записях утечек). */
  scanstore: { enabled: boolean; url: string; token: string; timeoutMs: number };
  /** photostore-api-gate: фотографии людей (ключ photos в записях утечек). */
  photostore: { enabled: boolean; url: string; token: string; timeoutMs: number };
  /** Внешние воркеры длительных заданий. gatewayUrl — адрес шлюза для них. */
  workers: {
    enabled: boolean;
    /** Адрес шлюза, который уходит воркерам в context; при wireguard — прокси шлюза на слушателе в туннеле. */
    gatewayUrl: string;
    transport: 'https' | 'wireguard';
    /** Туннель воркеров; null — transport = https. */
    wg: WorkersWg | null;
    /** Папка готовых сборок воркера для скачивания из окна «Воркеры»; '' — нет. */
    downloadsDir: string;
  };
  /** API VK: проверка нативных токенов в разделе администратора. */
  vk: { apiUrl: string; timeoutMs: number; minIntervalMs: number; /** Раздел «Поиск по VK» включён. */ search: boolean };
  /** API FunStat (база комментариев Telegram). Лимит частоты — свой у каждого токена, в таблице администратора. */
  funstat: { apiUrl: string; timeoutMs: number };
  /** Поиск личных страниц по имени пользователя (манифест сайтов Sherlock). */
  pages: { enabled: boolean; timeoutMs: number; concurrency: number; sideEffectProbes: boolean };
  /** Поиск по Google (перенос GHunt). masterToken пуст — имитация с вымышленными данными. В браузер токен не уходит. */
  google: {
    enabled: boolean; masterToken: string; timeoutMs: number; minIntervalMs: number;
    /** Базовый адрес Nominatim для адреса точки Wi-Fi ('' — не определять). Туда уходят найденные координаты. */
    reverseGeocodeUrl: string;
  };
  /**
   * Поиск по Email (GHunt + MOSINT). Ключи в браузер не уходят. google — часть «аккаунт Google» (сессия и пауза —
   * из google); sites — регистрации на сайтах (таймаут, параллельность и пробы с побочным действием — из pages).
   */
  email: {
    enabled: boolean;
    timeoutMs: number;
    google: boolean;
    sites: boolean;
    ipGeo: boolean;
    rdap: boolean;
    pastes: boolean;
    web: boolean;
    /** Проверка ящика по SMTP: helo — имя в EHLO, from — адрес в MAIL FROM ('' — пустой отправитель). */
    smtp: { enabled: boolean; helo: string; from: string };
    keys: { hibp: string; breachDirectory: string; intelx: string; emailrep: string; hunter: string };
    intelxUrl: string;
  };
  /**
   * Архивы страниц (служба RuLeaks.ArchiveBox): enabled — [config] site-archive; apiKey пуст — имитация.
   * Ключ в браузер не уходит.
   */
  siteArchive: {
    enabled: boolean; apiUrl: string; apiKey: string; timeoutMs: number; jobTimeoutMs: number; pollIntervalMs: number; keepMs: number;
    /** Плеер WACZ: origin ('' — нет), порт dev-плеера (0 — нет) и срок ссылки на просмотр. */
    playerUrl: string; playerPort: number; playerLinkMs: number;
  };
  /**
   * Хранилище файлов пользователей на сервере ([userstorage]): архивы страниц, позже — медиафайлы досье и другое.
   * storeDir пуст — хранения на сервере нет.
   */
  userStorage: { storeDir: string };
  /**
   * Google Диск пользователей для архивов страниц (работает вместе с siteArchive). clientId пуст — имитация в памяти.
   * Секреты в браузер не уходят.
   */
  drive: {
    clientId: string; clientSecret: string; redirectUrl: string; tokenSecret: string; folderName: string;
    timeoutMs: number; uploadTimeoutMs: number;
  };
  /** Алертинг через бот blind-postman; enabled — секция [alerting] задана. Токен в браузер и в журнал не уходит. */
  alerting: { enabled: boolean; apiUrl: string; apiToken: string; userAlias: string; groupAlias: string };
  /** Предупреждения загрузки: неизвестные ключи, отсутствие файла. */
  warnings: string[];
}

const DEV_COOKIE_SECRET = 'dev-only-cookie-secret-change-me-please';

/** Ищет config.ini вверх от cwd до корня монорепо (package.json с workspaces). */
export function findConfig(): string | null {
  if (process.env.FT_CONFIG) return resolve(process.env.FT_CONFIG);
  let dir = process.cwd();
  for (;;) {
    const candidate = join(dir, 'config.ini');
    if (existsSync(candidate)) return candidate;
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg) && readFileSync(pkg, 'utf8').includes('"workspaces"')) return null;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export const localDb = (host: string) => ['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase()) || host.startsWith('/');

/**
 * [workers]: адрес шлюза для воркеров. При wireguard — [workers] gateway-url (публичный https-адрес шлюза: воркер ходит
 * к нему напрямую, мимо ретранслятора), а если он пуст — прокси на слушателе в туннеле к [api] base-url.
 */
function workersConfig(c: Raw): AppConfig['workers'] {
  const w = c.workers;
  const own = w['gateway-url'].trim().replace(/\/+$/, '');
  const direct = own || c.api['base-url'].replace(/\/+$/, '');
  const downloadsDir = w['downloads-dir'].trim();
  if (w.transport !== 'wireguard') return { enabled: c.config.workers, gatewayUrl: direct, transport: 'https', wg: null, downloadsDir };
  // Проверка формы — в validate(); здесь только разбор, неверная подсеть даёт пустой префикс.
  const m = /^(\d{1,3})\.(\d{1,3})\.0\.0\/16$/.exec(w['wg-subnet']);
  const prefix = m && Number(m[1]) <= 255 && Number(m[2]) <= 255 ? `${Number(m[1])}.${Number(m[2])}` : '';
  const siteAddress = `${prefix}.0.1`;
  const port = w['wg-api-port'];
  return {
    enabled: c.config.workers,
    gatewayUrl: own || `http://${siteAddress}:${port}/worker/v1/gw`,
    transport: 'wireguard',
    downloadsDir,
    wg: {
      prefix, siteAddress, apiPort: port,
      publicKey: w['wg-public-key'],
      relays: w.relays.split(',').map((r) => r.trim()).filter(Boolean),
      peersFile: w['wg-peers-file'],
    },
  };
}

/** Открытый ключ WireGuard: 32 байта в base64. */
export const isWgKey = (s: string) => /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(s);
/** Ретранслятор: имя или IPv4 и порт UDP. */
const isRelay = (s: string) => /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?:\d{1,5}$/i.test(s) && Number(s.split(':')[1]) >= 1 && Number(s.split(':')[1]) <= 65535;

/**
 * Подсеть туннеля воркеров (первые два октета) — только из частных диапазонов: 10/8, 172.16/12, 192.168/16 и
 * 100.64/10. С чужой подсетью сайт увёл бы в туннель маршруты к настоящим адресам, а 0.x и 224+ не адреса узлов.
 */
const isPrivatePrefix = (prefix: string) => {
  const [a, b] = prefix.split('.').map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};

function db(d: RawDb): DbConfig {
  return {
    enabled: d.enabled, host: d.host, port: d.port, database: d.database, user: d.user, password: d.password,
    sslmode: d.sslmode ?? (localDb(d.host) ? 'prefer' : 'verify-full'), sslrootcert: d.sslrootcert, poolMax: d['pool-max'], connectTimeoutSec: d['connect-timeout-sec'],
  };
}

export class ConfigError extends Error {}

export function loadConfig(): AppConfig {
  const warnings: string[] = [];
  const file = findConfig();
  const raw: Record<string, Record<string, unknown>> = {};
  if (file) {
    if (!existsSync(file)) throw new ConfigError(`Файл конфигурации не найден: ${file}`);
    for (const [section, body] of Object.entries(parse(readFileSync(file, 'utf8')))) {
      if (body && typeof body === 'object') raw[section] = { ...(body as Record<string, unknown>) };
      else warnings.push(`ключ «${section}» вне секции — пропущен`);
    }
  } else {
    warnings.push('config.ini не найден — используются значения по умолчанию (демо-режим). Шаблон: config.example.ini');
  }

  // Неизвестные секции и ключи — предупреждение (опечатка не должна тихо превращаться в значение по умолчанию).
  const sections = SECTIONS as Record<string, z.ZodObject>;
  for (const [section, body] of Object.entries(raw)) {
    const sec = sections[section];
    if (!sec) {
      warnings.push(section === 'bot-db'
        ? 'секция [bot-db] больше не используется (пользователи и токены — в базе сайта) — удалите её'
        : `неизвестная секция [${section}]`);
      continue;
    }
    for (const k of Object.keys(body)) {
      if (k in sec.shape) continue;
      warnings.push(section === 'config' && k === 'bot-db-dev-quick-login-tg-id'
        ? '[config] bot-db-dev-quick-login-tg-id переименован в dev-quick-login-tg-id — старое имя не читается'
        : `неизвестный ключ [${section}] ${k}`);
    }
  }
  // Прежнее имя режима: базы бота больше нет, молча считать его internal нельзя — конфиг надо поправить.
  if (String(process.env.FT_CONFIG_AUTH ?? raw.config?.auth ?? '').trim().toLowerCase() === 'bot-db') {
    throw new ConfigError(`Ошибка в конфигурации${file ? ` (${file})` : ''}: [config] auth = bot-db больше не поддерживается — пользователи и токены теперь в базе сайта. Укажите auth = internal и удалите секцию [bot-db]`);
  }

  // Переопределения из окружения: FT_PROJECT_DB_PASSWORD → [project-db] password.
  for (const [section, sec] of Object.entries(sections)) {
    for (const key of Object.keys(sec.shape)) {
      const env = process.env[`FT_${section}_${key}`.toUpperCase().replace(/-/g, '_')];
      if (env !== undefined) (raw[section] ??= {})[key] = env;
    }
  }

  const parsed = Schema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `[${String(i.path[0])}] ${i.path.slice(1).map(String).join('.')}: ${i.message}`).join('; ');
    throw new ConfigError(`Ошибка в конфигурации${file ? ` (${file})` : ''}: ${msg}`);
  }
  const c: Raw = parsed.data;

  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(c.server.host);

  // [alerting]: секция (или её переменные окружения) есть — значит, алерты ждут; канал, который только выглядит
  // настроенным, выяснился бы при первой аварии, когда он и был нужен. Поэтому любая ошибка в ней — отказ запуска.
  const al = c.alerting;
  const alerting = { enabled: !!raw.alerting, apiUrl: al.api_url.trim().replace(/\/+$/, ''), apiToken: al.api_token.trim(), userAlias: al.send_to_user_alias.trim(), groupAlias: al.send_to_group_alias.trim() };
  if (alerting.enabled) {
    const bad = (why: string) => new ConfigError(`Ошибка в конфигурации${file ? ` (${file})` : ''}: [alerting] ${why}`);
    if (al.type.trim() !== 'blindpostman') throw bad(`type: «${al.type}», ожидается blindpostman`);
    let url: URL | null = null;
    try {
      url = new URL(alerting.apiUrl);
    } catch {
      // ниже
    }
    if (!url || !['http:', 'https:'].includes(url.protocol)) throw bad(`api_url: «${al.api_url}» — не адрес http(s)`);
    if (!alerting.apiToken) throw bad('api_token: пусто');
    if (!alerting.userAlias && !alerting.groupAlias) throw bad('не задан ни send_to_user_alias, ни send_to_group_alias');
  }
  const cfg: AppConfig = {
    file,
    auth: {
      mode: c.config.auth,
      passwordSha256: c.config['password-sha256'],
      user: { tgId: c.config['user-tg-id'], displayName: c.config['user-name'] || 'Следопыт' },
      devQuickLoginTgId: c.config['dev-quick-login-tg-id'],
    },
    server: {
      host: c.server.host,
      port: c.server.port,
      cookieSecret: c.server['cookie-secret'] || DEV_COOKIE_SECRET,
      sessionTtlMs: c.server['session-ttl-days'] * 86400_000,
      loopback,
      devLogin: c.server['dev-login'],
      trustProxy: c.server['trust-proxy'],
      secureCookie: c.server['secure-cookie'],
    },
    telegram: {
      botUsername: c.telegram['bot-username'].replace(/^@/, ''),
      loginSecret: c.telegram['login-secret'],
      loginLinkTtlMs: c.telegram['login-link-ttl-sec'] * 1000,
      siteUrl: c.telegram['site-url'].trim().replace(/\/+$/, ''),
    },
    projectDb: db(c['project-db']),
    api: {
      enabled: c.api.enabled,
      baseUrl: c.api['base-url'].replace(/\/+$/, ''),
      token: c.api.token,
      timeoutMs: c.api['timeout-sec'] * 1000,
      minIntervalMs: c.api['min-interval-ms'],
      pollIntervalMs: c.api['poll-interval-ms'],
      jobTimeoutMs: c.api['job-timeout-sec'] * 1000,
    },
    geo: {
      enabled: c.config['geo-search'],
      tiles: c['geo-search'].tiles,
      rasterUrl: c['geo-search']['raster-url'],
      rasterAttribution: c['geo-search']['raster-attribution'],
      pmtiles: c['geo-search'].pmtiles,
      assets: c['geo-search'].assets.replace(/\/+$/, ''),
      lang: c['geo-search'].lang || 'ru',
      maxZoom: c['geo-search']['max-zoom'],
    },
    scanstore: {
      enabled: c['scanstore-api'].enabled,
      url: c['scanstore-api'].url.replace(/\/+$/, ''),
      token: c['scanstore-api'].token,
      timeoutMs: c['scanstore-api']['timeout-sec'] * 1000,
    },
    photostore: {
      enabled: c['photostore-api'].enabled,
      url: c['photostore-api'].url.replace(/\/+$/, ''),
      token: c['photostore-api'].token,
      timeoutMs: c['photostore-api']['timeout-sec'] * 1000,
    },
    workers: workersConfig(c),
    vk: { apiUrl: c['vk-api']['api-url'].replace(/\/+$/, ''), timeoutMs: c['vk-api']['timeout-sec'] * 1000, minIntervalMs: c['vk-api']['min-interval-ms'], search: c.config['vk-search'] },
    funstat: { apiUrl: c['funstat-api']['api-url'].replace(/\/+$/, ''), timeoutMs: c['funstat-api']['timeout-sec'] * 1000 },
    pages: {
      enabled: c.config['pages-search'],
      timeoutMs: c['pages-search']['timeout-sec'] * 1000,
      concurrency: c['pages-search'].concurrency,
      sideEffectProbes: c['pages-search']['side-effect-probes'],
    },
    google: {
      enabled: c.config['google-search'],
      masterToken: c['google-search']['master-token'],
      timeoutMs: c['google-search']['timeout-sec'] * 1000,
      minIntervalMs: c['google-search']['min-interval-sec'] * 1000,
      reverseGeocodeUrl: c['google-search']['reverse-geocode'].replace(/\/+$/, ''),
    },
    email: {
      enabled: c.config['email-search'],
      timeoutMs: c['email-search']['timeout-sec'] * 1000,
      google: c['email-search'].google,
      sites: c['email-search'].sites,
      ipGeo: c['email-search']['ip-geo'],
      rdap: c['email-search'].rdap,
      pastes: c['email-search'].pastes,
      web: c['email-search']['web-mentions'],
      smtp: {
        enabled: c['email-search']['smtp-check'],
        helo: c['email-search']['smtp-helo'].trim() || hostname(),
        from: c['email-search']['smtp-from'].trim(),
      },
      keys: {
        hibp: c['email-search']['hibp-key'],
        breachDirectory: c['email-search']['breachdirectory-key'],
        intelx: c['email-search']['intelx-key'],
        emailrep: c['email-search']['emailrep-key'],
        hunter: c['email-search']['hunter-key'],
      },
      intelxUrl: c['email-search']['intelx-url'].replace(/\/+$/, ''),
    },
    siteArchive: {
      enabled: c.config['site-archive'],
      apiUrl: c['site-archive']['api-url'].replace(/\/+$/, ''),
      apiKey: c['site-archive']['api-key'],
      timeoutMs: c['site-archive']['timeout-sec'] * 1000,
      jobTimeoutMs: c['site-archive']['job-timeout-sec'] * 1000,
      pollIntervalMs: c['site-archive']['poll-interval-sec'] * 1000,
      keepMs: c['site-archive']['keep-min'] * 60_000,
      playerUrl: c['site-archive']['player-url'].replace(/\/+$/, ''),
      playerPort: c['site-archive']['player-port'],
      playerLinkMs: c['site-archive']['player-link-min'] * 60_000,
    },
    userStorage: { storeDir: c.userstorage['store-dir'].trim() },
    drive: {
      clientId: c['google-drive']['client-id'],
      clientSecret: c['google-drive']['client-secret'],
      redirectUrl: c['google-drive']['redirect-url'],
      tokenSecret: c['google-drive']['token-secret'],
      folderName: c['google-drive']['folder-name'] || 'RuLeaks.Следопыт — архивы',
      timeoutMs: c['google-drive']['timeout-sec'] * 1000,
      uploadTimeoutMs: c['google-drive']['upload-timeout-sec'] * 1000,
    },
    alerting,
    warnings,
  };

  if (cfg.google.enabled && cfg.google.reverseGeocodeUrl === NOMINATIM_PUBLIC && !loopback) {
    warnings.push('[google-search] reverse-geocode — публичный Nominatim: координаты найденных точек Wi-Fi уходят в OpenStreetMap, а его правила не допускают нагрузку сервиса; укажите свой экземпляр или оставьте пустым');
  }
  if (cfg.google.enabled && !cfg.google.masterToken) {
    warnings.push('[google-search] master-token не задан: поиск по Gaia ID и файлу Drive отвечает вымышленными данными (имитация) — получите токен: npm run google-login. Wi-Fi BSSID и Digital Asset Links работают и без него');
  }
  if (cfg.siteArchive.enabled && !cfg.drive.clientId) {
    warnings.push('[google-drive] client-id не задан: Google Диск для архивов — имитация в памяти сервера (сохранённые архивы пропадают при перезапуске)');
  }
  if (cfg.siteArchive.enabled && !cfg.siteArchive.apiKey) {
    warnings.push('[site-archive] api-key не задан: архивы страниц — имитация (вымышленные PDF и WACZ, служба RuLeaks.ArchiveBox не вызывается)');
  }
  if (cfg.email.enabled && cfg.email.google && !cfg.google.masterToken) {
    warnings.push('[google-search] master-token не задан: часть «Аккаунт Google» поиска по Email — вымышленные данные (имитация); выключить её — [email-search] google = false');
  }

  if (cfg.geo.enabled && cfg.geo.tiles === 'raster' && !loopback) {
    warnings.push('[geo-search] tiles = raster на сервере не на localhost: публичный сервер тайлов не рассчитан на продакшен и видит, какие районы смотрят пользователи — используйте tiles = pmtiles');
  }
  for (const k of ['pmtiles', 'assets'] as const) {
    if (cfg.geo.enabled && cfg.geo.tiles === 'pmtiles' && isUrl(cfg.geo[k]) && !loopback) {
      warnings.push(`[geo-search] ${k} — внешний адрес: браузеры пользователей ходят туда напрямую; в продакшене укажите путь к файлу на этом сервере`);
    }
  }

  // В соло-режиме dev-вход не нужен, а токен API задаётся в конфиге.
  if (cfg.auth.mode === 'internal') {
    if (cfg.api.token) warnings.push('[api] token не используется при [config] auth = internal — у каждого пользователя свой токен из базы сайта');
    // Вход по ссылке из настоящего бота без базы сайта: пользователей и токенов нет, доступ только у демо-учёток.
    if (cfg.telegram.loginSecret && !cfg.projectDb.enabled) {
      warnings.push('[telegram] login-secret задан, а [project-db] enabled = false: пользователи бота входят, но их токены не читаются — у всех «Токен не установлен» (только чтение)');
    }
  } else {
    cfg.server.devLogin = false;
  }

  validate(cfg);
  return cfg;
}

/** Включённое подключение должно быть заполнено; наружу (не localhost) — только с настоящим секретом и без dev-login. */
function validate(cfg: AppConfig) {
  const missing: string[] = [];
  for (const [name, d] of [['project-db', cfg.projectDb]] as const) {
    if (!d.enabled) continue;
    if (!localDb(d.host) && d.sslmode !== 'verify-full') missing.push('[' + name + '] sslmode = verify-full (удалённая БД)');
    for (const k of ['host', 'database', 'user', 'password'] as const) if (!d[k]) missing.push(`[${name}] ${k}`);
  }
  if (cfg.api.enabled && !/^https?:\/\//.test(cfg.api.baseUrl)) missing.push('[api] base-url');
  if (cfg.geo.enabled && cfg.geo.tiles === 'raster' && !/^https?:\/\/.*\{z\}.*\{x\}.*\{y\}/.test(cfg.geo.rasterUrl)) {
    missing.push('[geo-search] raster-url (https-адрес с {z}, {x}, {y})');
  }
  if (cfg.geo.enabled && cfg.geo.tiles === 'pmtiles') {
    for (const k of ['pmtiles', 'assets'] as const) if (!cfg.geo[k]) missing.push(`[geo-search] ${k} (tiles = pmtiles)`);
  }
  if (cfg.scanstore.enabled) {
    if (!isUrl(cfg.scanstore.url)) missing.push('[scanstore-api] url');
    if (!cfg.scanstore.token) missing.push('[scanstore-api] token');
  }
  if (cfg.photostore.enabled) {
    if (!isUrl(cfg.photostore.url)) missing.push('[photostore-api] url');
    if (!cfg.photostore.token) missing.push('[photostore-api] token');
  }
  if (!isUrl(cfg.vk.apiUrl)) missing.push('[vk-api] api-url (https://api.vk.com)');
  if (!isUrl(cfg.funstat.apiUrl)) missing.push('[funstat-api] api-url (https://funstat.info)');
  if (cfg.google.enabled && cfg.google.reverseGeocodeUrl && !isUrl(cfg.google.reverseGeocodeUrl)) missing.push('[google-search] reverse-geocode (https-адрес Nominatim или пусто)');
  if (cfg.google.enabled && cfg.google.masterToken && !cfg.google.masterToken.startsWith('aas_et/')) {
    missing.push('[google-search] master-token (мастер-токен Android начинается с aas_et/ — npm run google-login)');
  }
  if (cfg.siteArchive.enabled && cfg.siteArchive.apiKey && !isUrl(cfg.siteArchive.apiUrl)) missing.push('[site-archive] api-url (http://127.0.0.1:5797)');
  // Плеер — только origin: путь, query или фрагмент сломали бы адреса /wacz/ и проверку frame-src.
  if (cfg.siteArchive.playerUrl && !/^https?:\/\/[^/?#\s]+$/i.test(cfg.siteArchive.playerUrl)) missing.push('[site-archive] player-url (https://waczplayer.<домен>, без пути)');
  if (cfg.userStorage.storeDir && !isAbsolute(cfg.userStorage.storeDir)) missing.push('[userstorage] store-dir (абсолютный путь к каталогу)');
  if (cfg.siteArchive.playerPort && !cfg.siteArchive.playerUrl) missing.push('[site-archive] player-url (http://localhost:<player-port>)');
  if (cfg.siteArchive.enabled && cfg.drive.clientId) {
    if (!cfg.drive.clientSecret) missing.push('[google-drive] client-secret');
    if (!/\/site-archive\/google\/callback$/.test(cfg.drive.redirectUrl) || !isUrl(cfg.drive.redirectUrl)) {
      missing.push('[google-drive] redirect-url (https://<сайт>/site-archive/google/callback — как в настройках OAuth-клиента)');
    }
    if (cfg.drive.tokenSecret.length < 32) missing.push('[google-drive] token-secret (не короче 32 символов)');
  }
  if (cfg.email.enabled && cfg.email.keys.intelx && !isUrl(cfg.email.intelxUrl)) missing.push('[email-search] intelx-url (https://free.intelx.io или https://2.intelx.io)');
  const { mode } = cfg.auth;
  if (mode !== 'internal') {
    if (!/^\d{1,19}$/.test(cfg.auth.user.tgId)) missing.push('[config] user-tg-id (только цифры)');
    if (cfg.api.enabled && !cfg.api.token) missing.push(`[api] token (без бота токен API задаётся в конфиге: auth = ${mode})`);
  }
  if (cfg.auth.devQuickLoginTgId && !/^\d{1,19}$/.test(cfg.auth.devQuickLoginTgId)) missing.push('[config] dev-quick-login-tg-id (только цифры)');
  if (cfg.telegram.loginSecret && cfg.telegram.loginSecret.length < 32) missing.push('[telegram] login-secret (не короче 32 символов)');
  // Кнопку-ссылку бот принимает только https (CHECK в bot_notifications).
  if (cfg.telegram.siteUrl && !/^https:\/\/[^/\s]+$/.test(cfg.telegram.siteUrl)) missing.push('[telegram] site-url (https://<сайт> без пути или пусто)');
  if (mode === 'internal' && !cfg.telegram.loginSecret && !cfg.server.loopback) {
    cfg.warnings.push('[telegram] login-secret не задан: вход по ссылке из бота выключен, а dev-вход вне localhost запрещён — войти на сайт нельзя');
  }
  if (mode === 'password-sha256' && !validPasswordHash(cfg.auth.passwordSha256)) {
    missing.push('[config] password-sha256 (создайте scrypt-хеш командой npm run password-hash)');
  }
  if (!cfg.server.secureCookie) {
    cfg.warnings.push('[server] secure-cookie = false: только для отладки на localhost');
  }
  // Сервер виден не только с этой машины: слушает внешний адрес ИЛИ стоит за обратным прокси. Прод слушает
  // 127.0.0.1 за nginx, поэтому одного loopback мало — признаки прокси: trust-proxy задан или у сайта есть
  // внешний адрес ([telegram] site-url). Тогда dev-вход и общеизвестный секрет cookie недопустимы.
  const proxied = cfg.server.trustProxy !== false || !!cfg.telegram.siteUrl;
  const exposed = !cfg.server.loopback || proxied;
  const why = !cfg.server.loopback ? 'сервер слушает не только localhost' : 'сервер за обратным прокси: задан trust-proxy или [telegram] site-url';
  const devSecret = cfg.server.cookieSecret === DEV_COOKIE_SECRET;
  const devLogin = mode === 'internal' && cfg.server.devLogin;
  if (!cfg.server.loopback) {
    if (cfg.server.trustProxy === false) {
      cfg.warnings.push('[server] trust-proxy = false: за обратным прокси req.ip — адрес прокси, а не клиента (лимит попыток пароля общий на всех)');
    }
    if (mode === 'none') missing.push('[config] auth (none — только при host = 127.0.0.1 / localhost: сайт открыт без входа)');
    if (cfg.server.devLogin) missing.push('[server] dev-login = false (вход без бота допустим только на localhost)');
  }
  if (exposed) {
    if (cfg.server.trustProxy === true) missing.push('[server] trust-proxy (укажите адреса прокси или false)');
    if (!cfg.server.secureCookie) missing.push('[server] secure-cookie = true');
    if (mode === 'none' && cfg.server.loopback) missing.push('[config] auth (none недоступен за прокси)');
    if (!cfg.telegram.siteUrl || !URL.canParse(cfg.telegram.siteUrl) ||
        new URL(cfg.telegram.siteUrl).origin !== cfg.telegram.siteUrl || !cfg.telegram.siteUrl.startsWith('https://')) {
      missing.push('[telegram] site-url (точный HTTPS origin сайта)');
    }
    if (devSecret || cfg.server.cookieSecret.length < 32) missing.push(`[server] cookie-secret (не короче 32 символов — ${why})`);
    if (cfg.server.loopback && devLogin) missing.push(`[server] dev-login = false (вход без бота — любой посетитель вошёл бы под чужим Telegram ID; ${why})`);
  } else {
    if (devSecret) cfg.warnings.push('[server] cookie-secret не задан: cookie подписаны строкой из исходников — только для разработки; за nginx задайте свой (не короче 32 символов)');
    if (devLogin) cfg.warnings.push('[server] dev-login = true: вход без бота по Telegram ID открыт всем, кто достучится до порта, — только для разработки; за nginx выключите');
  }
  if (cfg.workers.downloadsDir && !isAbsolute(cfg.workers.downloadsDir)) missing.push('[workers] downloads-dir (абсолютный путь)');
  const wg = cfg.workers.wg;
  if (cfg.workers.enabled && wg) {
    if (!wg.prefix || !isPrivatePrefix(wg.prefix)) missing.push('[workers] wg-subnet (частная подсеть /16 вида 10.78.0.0/16)');
    if (!isWgKey(wg.publicKey)) missing.push('[workers] wg-public-key (содержимое /etc/wireguard/wgw.pub)');
    if (!wg.relays.length || !wg.relays.every(isRelay)) missing.push('[workers] relays (адрес:порт ретранслятора, через запятую)');
    if (wg.peersFile && !isAbsolute(wg.peersFile)) missing.push('[workers] wg-peers-file (абсолютный путь)');
    // Воркер ходит к шлюзу мимо туннеля — с токеном владельца задания, поэтому только https.
    if (!cfg.workers.gatewayUrl.startsWith('http://' + wg.siteAddress + ':') && !/^https:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/i.test(cfg.workers.gatewayUrl)) {
      missing.push('[workers] gateway-url (https://… — с запросами воркера уходит токен; пусто — шлюз через туннель)');
    }
    if (!wg.peersFile) cfg.warnings.push('[workers] wg-peers-file не задан: пиры wgw никуда не пишутся — воркеры не подключатся (только для разработки)');
  }
  if (missing.length) throw new ConfigError(`Не заданы или недопустимы: ${missing.join(', ')}`);
}

/** Внешний адрес (а не путь к файлу на сервере). */
export const isUrl = (s: string) => /^https?:\/\//i.test(s);

/** Строка подключения в формате libpq (для node-postgres / drizzle). */
export function pgUrl(d: DbConfig): string {
  const auth = `${encodeURIComponent(d.user)}${d.password ? `:${encodeURIComponent(d.password)}` : ''}`;
  return `postgres://${auth}@${d.host}:${d.port}/${encodeURIComponent(d.database)}?sslmode=${d.sslmode}&connect_timeout=${d.connectTimeoutSec}`;
}

/** Сводка для лога при старте — без паролей и секретов. */
export function describeConfig(cfg: AppConfig): string[] {
  const dbLine = (d: DbConfig) =>
    d.enabled ? `${d.user}@${d.host}:${d.port}/${d.database} (ssl ${d.sslmode}, pool ${d.poolMax})` : 'выключено — демо-данные в памяти';
  const auth = {
    internal: 'по ссылке из Telegram-бота, пользователи и токены — в базе сайта',
    none: `без входа, соло-пользователь ${cfg.auth.user.displayName} (tg ${cfg.auth.user.tgId})`,
    'password-sha256': `по паролю, соло-пользователь ${cfg.auth.user.displayName} (tg ${cfg.auth.user.tgId})`,
  }[cfg.auth.mode];
  return [
    `конфиг: ${cfg.file ?? 'по умолчанию'}; слушает ${cfg.server.host}:${cfg.server.port}`,
    `вход:      ${auth}`,
    `БД сайта:  ${dbLine(cfg.projectDb)}`,
    `API:       ${cfg.api.enabled ? `${cfg.api.baseUrl} (таймаут ${cfg.api.timeoutMs / 1000} с, интервал ${cfg.api.minIntervalMs} мс)` : 'выключено — имитация шлюза'}`,
    `сканы:     ${cfg.scanstore.enabled ? `${cfg.scanstore.url} (таймаут ${cfg.scanstore.timeoutMs / 1000} с)` : 'выключены'}`,
    `фото:      ${cfg.photostore.enabled ? `${cfg.photostore.url} (таймаут ${cfg.photostore.timeoutMs / 1000} с)` : 'выключены'}`,
    `геопоиск:  ${!cfg.geo.enabled ? 'выключен' : cfg.geo.tiles === 'raster' ? `растровые тайлы ${new URL(cfg.geo.rasterUrl.replace(/[{}]/g, '')).host}` : `PMTiles ${cfg.geo.pmtiles}`}`,
    `страницы:  ${cfg.pages.enabled ? `поиск личных страниц (таймаут ${cfg.pages.timeoutMs / 1000} с, параллельно ${cfg.pages.concurrency})` : 'выключен'}`,
    `Google:    ${!cfg.google.enabled ? 'выключен' : `${cfg.google.masterToken ? 'поиск по Google' : 'Gaia ID, Drive — имитация (нет мастер-токена); Wi-Fi и Asset Links — настоящие'} (таймаут ${cfg.google.timeoutMs / 1000} с, пауза ${cfg.google.minIntervalMs / 1000} с, адрес Wi-Fi: ${cfg.google.reverseGeocodeUrl || 'не определяется'})`}`,
    `Email:     ${cfg.email.enabled ? describeEmail(cfg) : 'выключен'}`,
    `архивы:    ${!cfg.siteArchive.enabled ? 'выключены' : cfg.siteArchive.apiKey ? `${cfg.siteArchive.apiUrl} (ожидание до ${cfg.siteArchive.jobTimeoutMs / 1000} с, файлы ${cfg.siteArchive.keepMs / 60_000} мин)` : 'имитация (нет api-key)'}${cfg.siteArchive.enabled ? `; Google Диск: ${cfg.drive.clientId ? `OAuth, папка «${cfg.drive.folderName}»` : 'имитация в памяти'}; плеер WACZ: ${cfg.siteArchive.playerUrl ? `${cfg.siteArchive.playerUrl}${cfg.siteArchive.playerPort ? ` (свой, порт ${cfg.siteArchive.playerPort})` : ''}` : 'нет'}` : ''}`,
    `воркеры:   ${!cfg.workers.enabled ? 'выключены' : cfg.workers.wg ? `через WireGuard: API ${cfg.workers.wg.siteAddress}:${cfg.workers.wg.apiPort}, ретрансляторы ${cfg.workers.wg.relays.join(', ')}, пиры ${cfg.workers.wg.peersFile || '— (не пишутся)'}, шлюз ${cfg.workers.gatewayUrl.startsWith('https://') ? `напрямую ${cfg.workers.gatewayUrl}` : 'через туннель'}` : `по HTTPS (/worker/v1), шлюз ${cfg.workers.gatewayUrl}`}`,
    `хранилище: ${cfg.userStorage.storeDir || 'нет ([userstorage] store-dir не задан)'}`,
    `алертинг:  ${cfg.alerting.enabled ? `${cfg.alerting.apiUrl} → ${[cfg.alerting.userAlias && `пользователь ${cfg.alerting.userAlias}`, cfg.alerting.groupAlias && `группа ${cfg.alerting.groupAlias}`].filter(Boolean).join(', ')}` : 'выключен (нет секции [alerting])'}`,
  ];
}

function describeEmail(cfg: AppConfig): string {
  const e = cfg.email;
  const keyed = Object.entries({ HIBP: e.keys.hibp, BreachDirectory: e.keys.breachDirectory, IntelX: e.keys.intelx, EmailRep: e.keys.emailrep, Hunter: e.keys.hunter })
    .filter(([, v]) => v).map(([k]) => k);
  const free = [e.google && (cfg.google.masterToken ? 'Google' : 'Google (имитация)'), e.sites && 'сайты', 'DNS', e.rdap && 'RDAP', e.ipGeo && 'ipapi', e.pastes && 'psbdmp', e.web && 'DuckDuckGo']
    .filter(Boolean);
  return `${free.join(', ')}; с ключами: ${keyed.length ? keyed.join(', ') : 'нет'} (таймаут ${e.timeoutMs / 1000} с)`;
}
