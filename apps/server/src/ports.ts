// Порты (интерфейсы) сервера. Роутеры зависят только от них; реализации выбирает src/deps.ts
// по флагам enabled в config.ini: adapters/memory (демо), adapters/postgres, adapters/http.
// actorId — кто выполняет действие (created_by / granted_by в БД).
import type { FunstatTokenView, GuestGrant, GuestKind, LeakImageField, VkTokenView } from '@ft/shared';
import type { FunstatCheck } from './funstat/request.ts';
import type { FunstatPool } from './funstat/pool.ts';
import type { VkCheck } from './vk/check.ts';
import type { VkPool } from './vk/pool.ts';

import type {
  Access, ArchiveChannelView, ArchiveFormat, ArchivePartStatus, WaczPdfLayout, ArchiveStoreSettings, ArchiveStoreUserRow, DataList, DataListSummary, ListCellEdit, ListColumn, ListRow, Dossier, DossierItem, DossierSummary, Fact, GraphEdge, GraphNode, Hypothesis,
  Investigation, InvestigationSummary, DossierRelation, RelationType, SearchJob, SearchPindex, SearchSection, Share, Tag, TgTracking, TgTrackingChange, User, UserSettings,
} from '@ft/shared';

// ---------- Вход и доступ пользователей ----------

export type LoginRequestStatus =
  | { status: 'pending' }
  | { status: 'expired' }
  /** displayName / username = null — бот их не сообщил: у существующего пользователя остаются прежние. */
  | { status: 'confirmed'; tgId: string; displayName: string | null; username: string | null };

/** Кого подтвердить при dev-входе: демо-учётку (имитация) или пользователя сайта по Telegram ID. */
export type DevLoginTarget = { profile: 'active' | 'expired' | 'colleague' } | { tgId: string };

/**
 * Вход и доступ: InternalBridge (auth = internal, база сайта), MemoryBotBridge (демо-учётки без [project-db]),
 * SoloBridge (соло-режимы). Имя историческое: раньше это был мост к базе бота pyruleaks-bot.
 */
export interface BotBridge {
  /** Какой dev-вход поддерживает реализация: profiles — демо-учётки, tgid — по Telegram ID, null — только через бота. */
  readonly devLogin: 'profiles' | 'tgid' | null;
  /** dev: подтвердить вход вместо бота. */
  devConfirm(nonce: string, who: DevLoginTarget): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Регистрирует одноразовый вход для dev-подтверждения (devConfirm). */
  createLoginRequest(meta: { userAgent?: string }): Promise<{ nonce: string; expiresAt: string }>;
  getLoginRequest(nonce: string): Promise<LoginRequestStatus>;
  /** Помечает запрос использованным — повторно по тому же nonce не войти. */
  consumeLoginRequest(nonce: string): Promise<void>;
  getAccess(tgId: string): Promise<Access>;
  /** UUID-токен шлюза пользователя. Никогда не уходит в браузер. */
  getApiToken(tgId: string): Promise<string | null>;
}

/** Доступ и токен пользователей по базе сайта (users.token_id → tokens). */
export interface UserAccessRepo {
  getAccess(tgId: string): Promise<Access>;
  getApiToken(tgId: string): Promise<string | null>;
  /** Есть ли пользователь с таким Telegram ID (dev-вход). */
  hasUser(tgId: string): Promise<boolean>;
}

// ---------- Поисковый шлюз ----------

export type GatewayAnswer =
  | { state: 'done'; jobId: string; result: unknown }
  | { state: 'running'; jobId: string }
  | { state: 'failed'; jobId: string | null; error: string; code?: number };

/** dsstalker-api-gate: синхронное окно 2 с, дальше опрос job.results. */
/**
 * На что клиент шлюза потратил время по запросам одного токена (нарастающим итогом, мс): длительные задания
 * берут разницу между двумя снимками для отчёта в журнале.
 */
export interface GatewayStats {
  /** Запросов отправлено (с повторами после отказа) и сколько из них ушло без паузы — с кодом последовательности. */
  requests: number;
  chained: number;
  /** Отказов «перегрузка» (код 5). */
  refused: number;
  /** Ожидание интервала между запросами. */
  waitMs: number;
  /** Сами запросы: от отправки до ответа. */
  httpMs: number;
  /** Паузы перед повтором после отказа. */
  pauseMs: number;
  /** Опросы job.results: число и время запросов. */
  polls: number;
  pollMs: number;
}

/** Пользователь Telegram, найденный по отображаемому имени. */
export interface TgNameMatch {
  id: string;
  name: string;
}

export interface SearchGateway {
  /** Счётчики времени по токену; null — запросов этим токеном не было (или клиент их не ведёт). */
  stats?(token: string): GatewayStats | null;
  start(token: string, path: string, params: Record<string, string>): Promise<GatewayAnswer>;
  poll(token: string, service: 'ruleaks' | 'tgcmnts', jobId: string): Promise<GatewayAnswer>;
  /** search_ids.bynik: Telegram ID по нику (отвечает сразу, без job.results). */
  tgIdsByNik(token: string, nik: string): Promise<string[]>;
  /** search_ids.byname: пользователи по отображаемому имени целиком (отвечает сразу). truncated — отданы не все. Отказ — GatewayError. */
  tgUsersByName(token: string, name: string): Promise<{ users: TgNameMatch[]; truncated: boolean }>;
  /**
   * comments.summary: сколько комментариев пользователя в базе, по всем группам (отвечает сразу, без текстов и без
   * предела comments.get; просмотренными у отслеживаемого они не становятся). Отказ — GatewayError.
   */
  tgCommentCount(token: string, tgid: string): Promise<number>;
  // Отслеживания пользователей Telegram (/tgcmnts/v1/trackings.*) — свои у каждого токена. Отказ — GatewayError.
  trackings(token: string): Promise<TgTracking[]>;
  /**
   * Что изменилось после последнего просмотра. Комментарии и реакции «забирает» поиск этим же токеном, а изменение
   * имени / ника / телефона — сам этот вызов: второй раз шлюз о нём не сообщит.
   */
  trackingChanges(token: string): Promise<TgTrackingChange[]>;
  /** Начать отслеживать. Уже отслеживаемому сбросило бы уведомление шлюза (notify_alias) — сначала проверить список. */
  trackingAdd(token: string, tgid: string): Promise<void>;
  /** Приостановить / возобновить с текущего момента. */
  trackingFreeze(token: string, tgid: string, frozen: boolean): Promise<void>;
  trackingDelete(token: string, tgid: string): Promise<void>;
}

/** Отказ шлюза или нет связи с ним; message — по-русски для пользователя, code — код ошибки шлюза. */
export class GatewayError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

// ---------- Хранилище сканов документов ----------

/** Метаданные скана без metainfo (OCR-текст — самая тяжёлая часть, браузеру не нужен). */
export interface ScanMeta {
  id: string;
  doctype: string;
  docnum: string | null;
  personName: string | null;
  personBday: string | null;
  /** sha256 файла: одна и та же картинка бывает загружена в хранилище несколько раз (под разными uuid). */
  sha256: string | null;
  width: number;
  height: number;
}

/** Картинка скана или фотография: тело потоком и заголовки для кэша браузера. notModified — ответ на If-None-Match. */
export type ScanImage =
  | { status: 'ok'; body: ReadableStream<Uint8Array>; contentType: string; length: string | null; etag: string | null; lastModified: string | null }
  | { status: 'not-modified'; etag: string | null }
  | { status: 'not-found' };

/** Хранилище сканов или фотографий недоступно или ответило ошибкой (не «картинки нет») — роутер отдаёт BAD_GATEWAY, /scans — 502. */
export class ScanStoreError extends Error {}

/** Хранилище картинок: общее у scanstore и photostore. */
export interface ImageStore {
  /**
   * ifNoneMatch — ETag (sha256) из кэша браузера. If-Modified-Since не передаётся: в кэше под этим адресом может
   * лежать чужой ответ (index.html от прокси, пока /scans не проксировался), и по дате хранилище ответило бы 304 на него.
   */
  image(id: string, cond: { ifNoneMatch?: string }): Promise<ScanImage>;
}

/** scanstore-api-gate: uuid сканов приходят в записях утечек (ключ scans). */
export interface ScanStore extends ImageStore {
  /** null — скана нет. */
  meta(id: string): Promise<ScanMeta | null>;
}

/**
 * photostore-api-gate: uuid фотографий — ключ photos записей утечек. Метаданные не запрашиваются: подписей там нет
 * (только размеры и векторы лиц), а двух одинаковых файлов хранилище не держит.
 */
export type PhotoStore = ImageStore;

// ---------- Архивы страниц (служба RuLeaks.ArchiveBox) ----------

/** Часть файла: байты start…end включительно (как в заголовке Range). */
export interface ByteRange {
  start: number;
  end: number;
}

/** Готовый файл архива: размер и поток чтения (с диска службы или из памяти имитации); range — только часть. */
export interface ArchiveFile {
  size: number;
  open(range?: ByteRange): NodeJS.ReadableStream;
}

/** Состояние захвата в службе. done — служба закончила (по каждому формату — свой итог). */
export interface ArchivePoll {
  stage: 'queued' | 'capturing' | 'done';
  parts: Partial<Record<ArchiveFormat, { status: ArchivePartStatus; error: string | null; file: ArchiveFile | null }>>;
}

/**
 * Служба недоступна или ответила ошибкой. code: AUTH — токен отвергнут, HTTP — неожиданный ответ, NET — нет связи,
 * TIMEOUT — не ответила вовремя, PARSE — ответ не по контракту (форк ArchiveBox, docs/ARCHITECTURE.md §4.1).
 */
export class SiteArchiveError extends Error {
  constructor(public readonly code: 'AUTH' | 'HTTP' | 'NET' | 'TIMEOUT' | 'PARSE', message: string) {
    super(message);
  }
}

/** Служба снимков страниц. ref — её идентификатор захвата (crawl_id), всё удаляется одним remove. */
export interface SiteArchiver {
  /** Имитация: файлы вымышленные, служба не вызывается. */
  readonly demo: boolean;
  /** channel — имя канала выхода службы; null — канал службы по умолчанию (или каналов нет). */
  start(url: string, formats: ArchiveFormat[], signal: AbortSignal, channel: string | null): Promise<string>;
  /** Каналы выхода службы; [] — каналов нет (страницы открываются с адреса сервера). */
  channels(signal: AbortSignal): Promise<ArchiveChannelView[]>;
  poll(ref: string, signal: AbortSignal): Promise<ArchivePoll>;
  /** Удалить захват со всеми файлами; уже удалённый — не ошибка. */
  remove(ref: string): Promise<void>;
  /**
   * PDF страницы готового WACZ: служба воспроизводит её из файла и печатает (POST ruleaks/wacz-pdf). ts — время
   * снимка (14 цифр) или null. Отказ по существу — WaczPdfRefused, недоступность службы — SiteArchiveError.
   */
  waczPdf(wacz: WaczPdfSource, page: { url: string; ts: string | null; layout: WaczPdfLayout }, signal: AbortSignal): Promise<{ pdf: Buffer; pages: number }>;
}

/** WACZ для печати: размер и чтение целиком. */
export interface WaczPdfSource {
  size: number;
  open(): Promise<NodeJS.ReadableStream>;
}

/**
 * Служба не сделала PDF из WACZ: NO_PAGE — страницы нет в архиве, UNREADABLE — файл не читается как WACZ, TOO_BIG —
 * больше её предела, BUSY — занята, TIMEOUT — не успела, UNSUPPORTED — служба старше этой функции, SOURCE — сам WACZ
 * (на Диске, у воркера) читается слишком долго или чтение оборвалось, FAILED — прочее.
 */
export class WaczPdfRefused extends Error {
  constructor(public readonly code: 'NO_PAGE' | 'UNREADABLE' | 'TOO_BIG' | 'BUSY' | 'TIMEOUT' | 'UNSUPPORTED' | 'SOURCE' | 'FAILED', message: string) {
    super(message);
  }
}

// ---------- Google Диск пользователей (архивы страниц) ----------

/** Подключённый Диск: refreshToken — зашифрованный (drive/crypto.ts), folderId — папка приложения. */
export interface DriveAccount {
  userId: string;
  email: string;
  refreshToken: string;
  folderId: string | null;
}

export interface DriveAccountRepo {
  get(userId: string): Promise<DriveAccount | null>;
  save(a: DriveAccount): Promise<void>;
  /** Записать папку приложения — только в то же подключение (refreshToken); false — его уже нет или оно другое. */
  setFolder(userId: string, refreshToken: string, folderId: string): Promise<boolean>;
  remove(userId: string): Promise<void>;
}

/**
 * Диск отказал. code: NOT_CONNECTED — у пользователя Диск не подключён; REVOKED — доступ отозван в аккаунте Google;
 * SCOPE — при подключении не дали доступ к Диску; NOT_FOUND — файла нет (удалён на Диске); CHANGED — файл на Диске
 * не тот (другой sha256 или не этого досье); HTTP / NET / TIMEOUT — сбой Google.
 */
export class DriveError extends Error {
  constructor(public readonly code: 'NOT_CONNECTED' | 'REVOKED' | 'SCOPE' | 'NOT_FOUND' | 'CHANGED' | 'HTTP' | 'NET' | 'TIMEOUT', message: string) {
    super(message);
  }
}

export interface DriveUpload {
  format: ArchiveFormat;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  open(): NodeJS.ReadableStream;
}

/** Где лежит файл и чей он: проверяется перед отдачей (appProperties файла на Диске). */
export interface DriveFileRef {
  dossierId: string;
  itemId: string;
  fileId: string;
}

export interface DriveStorage {
  /** Имитация: «Диск» в памяти сервера. */
  readonly demo: boolean;
  readonly folderName: string;
  /** Куда отправить браузер для подключения (Google OAuth или сразу обратный адрес — в имитации). */
  connectUrl(state: string): string;
  /** Обмен кода из обратного вызова на доступ; записывает подключение. */
  connect(userId: string, code: string): Promise<{ email: string }>;
  status(userId: string): Promise<{ email: string } | null>;
  /** Отключить: отозвать доступ у Google и забыть токен. Файлы на Диске остаются. */
  disconnect(userId: string): Promise<void>;
  /** Загрузить файлы архива в папку досье на Диске пользователя; ответ — id файлов в порядке files. */
  upload(userId: string, place: { dossierId: string; dossierTitle: string; itemId: string }, files: DriveUpload[], signal: AbortSignal): Promise<string[]>;
  /** Поток файла с Диска владельца (owner — LinkArchive.by); range — только часть (size — всё равно полный размер). */
  open(owner: string, ref: DriveFileRef, range?: ByteRange): Promise<{ size: number; body: NodeJS.ReadableStream }>;
  /** Удалить файлы в корзину Диска владельца; ошибки — только в журнал. */
  trash(owner: string, fileIds: string[]): Promise<void>;
}

// ---------- Хранилище файлов на сервере ([userstorage] store-dir): архивы страниц и медиа досье ----------

/**
 * Файл в хранилище сервера (archive_store_files): файл архива страницы (kind = archive) или медиафайл досье (media).
 * reserved — место занято, файл ещё пишется; stored — записан.
 */
export interface StoredArchiveFile {
  tempOwner?: string | null;
  id: string;
  ownerId: string;
  kind: 'archive' | 'media';
  dossierId: string;
  /** Элемент досье; у медиафайла null, пока файл загружен, а элемент ещё не создан. */
  itemId: string | null;
  /** Запись LinkArchive; у медиафайла null. */
  archiveId: string | null;
  /** Расширение файла на диске: pdf | wacz у архива, jpg | png | gif | webp | pdf у медиа. */
  format: string;
  /** Тип содержимого медиафайла; у архива null. */
  mime: string | null;
  size: number;
  sha256: string;
  state: 'reserved' | 'stored';
  createdAt: string;
}

/**
 * Места нет. DENIED — квота пользователя 0 (должен разрешить администратор); QUOTA — не помещается в его квоту;
 * FULL — исчерпан общий предел хранилища или на томе мало свободного места.
 */
export class StoreRefused extends Error {
  constructor(public readonly code: 'DENIED' | 'QUOTA' | 'FULL') {
    super(`STORE_${code}`);
  }
}

/**
 * Учёт хранилища архивов на сервере: строки файлов, квоты пользователей и общие настройки. Сами файлы — на диске
 * (archive/store.ts). Занятое место пользователя — сумма размеров его строк, включая reserved.
 */
export interface ArchiveStoreRepo {
  settings(): Promise<ArchiveStoreSettings>;
  setSettings(s: ArchiveStoreSettings, actorId: string): Promise<ArchiveStoreSettings>;
  /** Квота пользователя (своя или по умолчанию) и занятое им место. */
  usage(userId: string): Promise<{ quota: number; used: number; files: number }>;
  total(): Promise<{ used: number; files: number }>;
  /** Своя квота пользователям (bytes = null — вернуть квоту по умолчанию); ответ — скольким записано. */
  setQuota(userIds: string[], bytes: number | null, actorId: string): Promise<number>;
  /** Все пользователи с квотой и занятым местом — таблица администратора. */
  users(): Promise<ArchiveStoreUserRow[]>;
  /**
   * Занять место под файлы одного архива: проверка квоты владельца и общего предела и вставка строк reserved — под
   * одной блокировкой, чтобы два сохранения разом не превысили квоту. Места нет — StoreRefused.
   */
  reserve(files: Array<Omit<StoredArchiveFile, 'state' | 'createdAt'>>, diskFree?: () => Promise<number>): Promise<void>;
  /** Принятый потоком файл (медиа или загруженный WACZ): тип и sha256 стали известны после приёма. */
  describeMedia(id: string, file: Pick<StoredArchiveFile, 'format' | 'mime' | 'sha256'>): Promise<void>;
  /** Файлы записаны: reserved → stored. */
  commit(ids: string[]): Promise<void>;
  get(id: string): Promise<StoredArchiveFile | null>;
  /** Убрать строки (место освобождается); ответ — убранные строки. */
  remove(ids: string[]): Promise<StoredArchiveFile[]>;
  /** Медиафайл привязан к элементу досье (элемент создан или сохранён с адресом этого файла). */
  attach(id: string, itemId: string, dossierId: string): Promise<void>;
  /** Импорт: файл, записанный заранее (досье ещё не было), переходит к досье и его элементу. */
  adopt(id: string, ownerId: string, itemId: string, dossierId: string): Promise<void>;
  markDeleting(ids: string[], before?: Date, reserved?: boolean): Promise<StoredArchiveFile[]>;
  pendingDeletes(): Promise<StoredArchiveFile[]>;
  /** Медиафайлы, так и не привязанные к элементу досье (окно закрыли после загрузки), созданные раньше before. */
  unattached(before: Date): Promise<StoredArchiveFile[]>;
  /** Файлы досье (всего или одного элемента) — чтобы убрать их вместе с досье или элементом. */
  byDossier(dossierId: string, itemId?: string): Promise<StoredArchiveFile[]>;
  /**
   * Архивы, записанные раньше before, на которые не ссылается ни одна запись живого досье: сервер упал между записью
   * файла и записью в досье. Проверка и отметка на удаление — одним запросом; ответ — отмеченные (finishDeletes).
   */
  dropOrphanArchives(before: Date): Promise<StoredArchiveFile[]>;
  /** Незавершённые сохранения (reserved) старше before — остались после сбоя. */
  stale(before: Date): Promise<StoredArchiveFile[]>;
}

// ---------- Хранилище сайта ----------

/** Имя нового пользователя, если бот его не сообщил (displayName = null). */
export const DEFAULT_DISPLAY_NAME = 'Пользователь бота';

export interface UserRepo {
  /** username не передан — оставить, null — удалить. displayName = null оставляет прежнее имя. */
  upsertByTgId(u: { tgId: string; displayName: string | null; username?: string | null }): Promise<{ id: string }>;
  get(id: string): Promise<Omit<User, 'access'> | null>;
  findByUsername(username: string): Promise<Omit<User, 'access' | 'settings'> | null>;
  findByTgId(tgId: string): Promise<Omit<User, 'access' | 'settings'> | null>;
  /** set — записать ключи, reset — убрать (вернуть значение по умолчанию). Ответ — полные настройки после изменения. */
  updateSettings(id: string, set: Record<string, unknown>, reset: string[]): Promise<UserSettings>;
  /** Администратор (users.admin): ему можно привязывать общие воркеры. В памяти — никто. */
  isAdmin(id: string): Promise<boolean>;
  /** Пользователи с действующим токеном — для фоновой проверки отслеживаний. */
  withToken(): Promise<{ id: string; tgId: string }[]>;
}

/** Отметка активности пользователя: seenAt — последний запрос (любой), at / operation — последнее действие. */
export interface ActivityMark {
  userId: string;
  seenAt: Date;
  at: Date | null;
  /** Имя процедуры tRPC; вход запроса сюда не попадает. */
  operation: string | null;
}

/** Последняя активность пользователей (user_activity): по строке на пользователя. Пишет activity.ts пачками. */
export interface ActivityRepo {
  save(marks: ActivityMark[]): Promise<void>;
  /** Все отметки, недавние первыми (раздел администратора). */
  list(): Promise<ActivityRow[]>;
  /** Пользователи, которым выдан токен (tokens.token → users.token_id); обычно один или никого. */
  byToken(token: string): Promise<TokenUser[]>;
}

/** Пользователь, найденный администратором по токену. Сам токен в ответ не попадает. */
export interface TokenUser {
  userId: string;
  tgId: string;
  displayName: string;
  username: string | null;
}

/** Строка таблицы активности для раздела администратора; время — ISO. */
export interface ActivityRow {
  userId: string;
  tgId: string;
  displayName: string;
  username: string | null;
  seenAt: string;
  at: string | null;
  operation: string | null;
  /** Включена ли пользователю подробная диагностика в журнал (users.settings.diag). */
  diag: boolean;
}

export interface SessionRepo {
  create(userId: string, ttlMs: number): Promise<string>;
  get(sid: string): Promise<{ userId: string } | null>;
  delete(sid: string): Promise<void>;
  deleteAllForUser(userId: string): Promise<void>;
}

/** Действующий гостевой доступ: что и кому открыто. */
export interface GuestAccess { id: string; kind: GuestKind; objectId: string; tgId: string }

/** Гостевой доступ к объекту по Telegram ID (таблицы guest_grants, guest_sessions). Прав не проверяет — это дело роутера. */
export interface GuestRepo {
  list(kind: GuestKind, objectId: string): Promise<GuestGrant[]>;
  /** Новый доступ; у этого Telegram ID уже есть — меняется только срок, код остаётся прежним. */
  grant(g: { kind: GuestKind; objectId: string; tgId: string; code: string; days: number }, actorId: string): Promise<GuestGrant>;
  revoke(kind: GuestKind, objectId: string, id: string): Promise<void>;
  /** Доступ с этим кодом, если он выдан этому Telegram ID и не истёк. */
  byCode(code: string, tgId: string): Promise<GuestAccess | null>;
  /** Сеанс браузера; sid — уже имеющийся (открывает ещё один объект) или null. Возвращает sid для cookie. */
  openSession(sid: string | null, grantId: string, name: string | null, ttlMs: number): Promise<string>;
  /** Доступ с этим кодом, если его открывает этот сеанс и не истекли ни сеанс, ни доступ. */
  bySession(sid: string, code: string): Promise<GuestAccess | null>;
  opened(grantId: string): Promise<void>;
}

/** Служебные поля задачи, которые не уходят в браузер. */
export interface SearchJobInternals {
  userId: string;
  gatewayJobId: string | null;
  gatewayService: 'ruleaks' | 'tgcmnts';
}

export interface SearchRepo {
  /**
   * Можно ли отдать сканы (field = 'photos' — фотографии) из результата этого поиска. Только снимок ответа шлюза
   * в собственной видимой истории. Импорт и правленая копия не выдают прав.
   */
  permitsScans(jobId: string, userId: string, ids: string[], field?: LeakImageField): Promise<boolean>;
  create(job: Omit<SearchJob, 'id'> & SearchJobInternals): Promise<SearchJob>;
  /** savedResult — сохранённые для редактирования данные (правленая копия result); null — их нет. */
  get(id: string, userId: string): Promise<(SearchJob & SearchJobInternals & { savedResult: unknown }) | null>;
  /** Записать (или убрать — null) сохранённые для редактирования данные своего поиска. */
  setSaved(id: string, userId: string, data: unknown): Promise<void>;
  /** Расчёт PIndex по комментариям своего поиска; null — не считали (или поиска нет). */
  pindex(id: string, userId: string): Promise<SearchPindex | null>;
  /** false — своего поиска с таким id нет. */
  setPindex(id: string, userId: string, data: SearchPindex): Promise<boolean>;
  update(id: string, patch: Partial<SearchJob> & Partial<SearchJobInternals>): Promise<void>;
  listRecent(userId: string, section: SearchSection, limit: number): Promise<SearchJob[]>;
  /**
   * Очистка истории раздела: поиски удаляются вместе с найденным и с сохранёнными для редактирования данными. Снимки,
   * прикреплённые к досье, в PostgreSQL-адаптере остаются (pinned) и только скрываются из истории, пока на них ссылается
   * хоть одно досье. Ответ — сколько строк убрано из истории.
   */
  clear(userId: string, section: SearchSection): Promise<number>;
  /**
   * Снимки, которые досье могли перестать использовать: ненужные ни одному досье открепляются, а уже убранные из
   * истории удаляются. Удаление элемента и досье в PostgreSQL делает это само; вызывает импорт — в самом конце, когда
   * все досье файла записаны (снимок мог перейти в другое).
   */
  release(ids: string[]): Promise<void>;
  /**
   * Снимок из файла импорта: закреплён и не виден в истории. Такой же снимок пользователя (раздел, вид, запрос,
   * время запуска) уже есть — возвращается его id, второй не заводится (повторный импорт того же файла).
   */
  importSnapshot(userId: string, job: Omit<SearchJob, 'id'>): Promise<string>;
}

/** all — всё, что пользователь может открыть: свои, расшаренные ему и (для расследований) публичные. */
export type Scope = 'all' | 'mine' | 'shared' | 'public';

/**
 * Фильтр списков: title — подстрока названия без учёта регистра; tagIds — теги словаря пользователя,
 * объект должен иметь все (сравниваются тексты: подходит и такой же тег из словаря соавтора).
 */
export interface ListFilter {
  title?: string;
  tagIds?: string[];
  /** Обложки не нужны (короткий список для выбора): встроенная обложка — до мегабайта на досье. */
  noCovers?: boolean;
}

/** Словарь тегов пользователя. Тег чужого словаря не виден и не правится (NOT_FOUND). */
export interface TagRepo {
  list(userId: string): Promise<Tag[]>;
  /** Тег с таким текстом уже есть в словаре — TagExists. */
  create(userId: string, text: string, color: string): Promise<Tag>;
  update(userId: string, id: string, patch: { text?: string; color?: string }): Promise<Tag>;
  /** Удаление из словаря снимает тег со всех досье и расследований. */
  remove(userId: string, id: string): Promise<void>;
}

/** Связи между досье персон и словарь их типов. */
export interface RelationRepo {
  /** Предопределённые типы + словарь пользователя. */
  listTypes(userId: string): Promise<RelationType[]>;
  /** Такой тип уже есть (свой или предопределённый) — Conflict RELATION_TYPE_EXISTS. */
  createType(userId: string, text: string): Promise<RelationType>;
  /** Все связи этого типа. */
  ofType(typeId: string): Promise<DossierRelation[]>;
  /**
   * Только свой тип; вместе с ним удаляются и связи этого типа. allowed — id связей, которые удалить можно
   * (права проверил вызывающий): нашлась другая — Conflict RELATION_TYPE_USED, и ничего не удаляется.
   */
  removeType(userId: string, id: string, allowed: string[]): Promise<void>;
  /** Связи, где досье — любая из сторон. */
  list(dossierId: string): Promise<DossierRelation[]>;
  /** Связи внутри заменяемого набора. При подтверждении импорта блокируются до фиксации. */
  within(ids: string[]): Promise<DossierRelation[]>;
  get(id: string): Promise<DossierRelation | null>;
  /**
   * Связь типа typeId между досье dossierId и otherId. Пояснения — с точки зрения каждой стороны:
   * note — в досье dossierId, otherNote — в досье otherId (undefined — не менять). Если связь того же типа
   * между этими досье уже есть (в любом направлении), обновляются её пояснения, а не заводится вторая.
   */
  add(
    r: { dossierId: string; otherId: string; typeId: string; note?: string | null; otherNote?: string | null },
    actorId: string,
  ): Promise<DossierRelation>;
  remove(id: string): Promise<void>;
}

/** Теги объекта задаются списком id тегов из словарей (порядок — как в списке). */
export type DossierPatch = Partial<Pick<Dossier, 'title' | 'summaryMd' | 'visibility' | 'memberIds' | 'coverMediaUrl'> & { tagIds: string[] }>;
export type InvestigationPatch = Partial<Pick<Investigation, 'title' | 'descriptionMd' | 'visibility'> & { tagIds: string[] }>;

/** Объект по сквозному uid среди живых объектов владельца (импорт: есть ли уже копия). */
export interface UidMatch {
  version: number;
  id: string;
  uid: string;
  title: string;
}

/** Содержимое досье при импорте: заменяет всё, кроме владельца, uid, видимости и доступов. */
export type DossierContent = Pick<Dossier, 'kind' | 'title' | 'summaryMd' | 'memberIds' | 'items' | 'coverMediaUrl'> & { tagIds: string[] };
/** Содержимое расследования при импорте (как у досье). */
export type InvestigationContent = Pick<Investigation, 'title' | 'descriptionMd' | 'nodes' | 'edges' | 'facts' | 'hypotheses'> & {
  tagIds: string[];
};

/**
 * «Шапка» досье: всё, что нужно для проверки прав (can/roleOf) и для ссылки на него (название, обложка, вид),
 * без элементов, сводки и участников. Для списков участников, узлов графа и связей — вместо полного get().
 */
export type DossierHead = Pick<Dossier, 'id' | 'ownerId' | 'kind' | 'title' | 'visibility' | 'publicToken' | 'shares' | 'coverMediaUrl'>;

/** Значение атрибута и досье, в котором оно записано. */
export interface DossierAttr {
  value: string;
  dossier: Pick<Dossier, 'id' | 'kind' | 'title'>;
}

export interface DossierRepo {
  /** Id живого досье по токену публичной ссылки. */
  findPublic(token: string): Promise<string | null>;
  list(userId: string, scope: Exclude<Scope, 'public'>, filter?: ListFilter): Promise<DossierSummary[]>;
  get(id: string): Promise<Dossier | null>;
  /**
   * Шапки живых досье из списка id (порядок произвольный; несуществующие и не-uuid пропускаются). noCovers — без
   * обложек (coverMediaUrl = null): для проверки прав они не нужны, а это картинки до мегабайта.
   */
  heads(ids: string[], opts?: { noCovers?: boolean }): Promise<DossierHead[]>;
  /**
   * Все атрибуты типа key в досье, доступных пользователю для чтения (свои и расшаренные ему), — по названию досье.
   * value — как записано в досье: сравнивать через attrValueKey.
   */
  attrs(userId: string, key: string): Promise<DossierAttr[]>;
  /** uid не задан — новый. */
  create(d: Pick<Dossier, 'ownerId' | 'kind' | 'title' | 'summaryMd'> & { uid?: string }): Promise<Dossier>;
  findByUid(ownerId: string, uids: string[]): Promise<UidMatch[]>;
  /** Полная замена содержимого (импорт поверх прежней копии); элементы приходят с новыми id. */
  replaceContent(id: string, content: DossierContent, actorId: string): Promise<Dossier>;
  update(id: string, version: number, patch: DossierPatch): Promise<Dossier>;
  addItem(id: string, item: DossierItem, actorId: string): Promise<Dossier>;
  /** Несколько элементов одной правкой (одна транзакция, одно повышение version). */
  addItems(id: string, items: DossierItem[], actorId: string): Promise<Dossier>;
  updateItem(id: string, item: DossierItem): Promise<Dossier>;
  removeItem(id: string, itemId: string): Promise<Dossier>;
  reorderItems(id: string, orderedIds: string[]): Promise<Dossier>;
  setShares(id: string, shares: Share[], actorId: string, expected: number, publish: boolean): Promise<Dossier>;
  remove(id: string): Promise<void>;
}

export interface InvestigationRepo {
  findPublic(token: string): Promise<string | null>;
  list(userId: string, scope: Scope, filter?: ListFilter): Promise<InvestigationSummary[]>;
  get(id: string): Promise<Investigation | null>;
  create(i: Pick<Investigation, 'ownerId' | 'title' | 'descriptionMd'> & { uid?: string }): Promise<Investigation>;
  findByUid(ownerId: string, uids: string[]): Promise<UidMatch[]>;
  /** Полная замена графа, фактов и гипотез (импорт); все id — новые. */
  replaceContent(id: string, content: InvestigationContent, actorId: string): Promise<Investigation>;
  update(id: string, version: number, patch: InvestigationPatch): Promise<Investigation>;
  /** Граф сохраняется целиком (редактор шлёт состояние после серии правок). */
  saveGraph(id: string, version: number, nodes: GraphNode[], edges: GraphEdge[]): Promise<Investigation>;
  /** expected — версия расследования, по которой проверена правка; другая — VersionConflict. */
  upsertFact(id: string, fact: Fact, actorId: string, expected?: number): Promise<Investigation>;
  removeFact(id: string, factId: string): Promise<Investigation>;
  upsertHypothesis(id: string, h: Hypothesis, actorId: string, expected?: number): Promise<Investigation>;
  removeHypothesis(id: string, hId: string): Promise<Investigation>;
  setShares(id: string, shares: Share[], actorId: string, expected: number, publish: boolean): Promise<Investigation>;
  remove(id: string): Promise<void>;
}

/** Свойства списка, которые меняет update; tagIds — теги целиком (id из словарей пользователей). */
export type DataListPatch = Partial<Pick<DataList, 'title' | 'descriptionMd' | 'visibility'>> & { tagIds?: string[] };

/** Список без строк: права, структура и число строк — для проверок перед правкой (строк могут быть тысячи). */
export type DataListHead = Omit<DataList, 'rows'> & { rowCount: number };

/** Ответ на правку строк — без самих строк (они уже есть у клиента): версия (от правки строк не растёт) и время правки. */
export interface DataListStamp {
  version: number;
  updatedAt: string;
}

/** Что операция меняет в строках: changed — строки с новыми ячейками, removed — id удаляемых, order — id всех оставшихся в новом порядке (нет — прежний). */
export interface DataListRewrite {
  changed: ListRow[];
  removed: string[];
  order?: string[];
}

/**
 * Списки («пакетные операции»): adapters/postgres/lists.ts при [project-db], иначе adapters/memory/lists.ts.
 * Свойства и структура версионируются (update, saveColumns), правки строк — нет: они не конфликтуют ни между собой,
 * ни с правкой свойств и структуры (версию не меняют — иначе при идущем поиске списком нельзя было бы поставить
 * тег) и отвечают только временем правки, без строк.
 */
export interface DataListRepo {
  findPublic(token: string): Promise<string | null>;
  list(userId: string, scope: Exclude<Scope, 'public'>, filter?: ListFilter): Promise<DataListSummary[]>;
  get(id: string): Promise<DataList | null>;
  head(id: string): Promise<DataListHead | null>;
  create(l: Pick<DataList, 'ownerId' | 'title' | 'descriptionMd'> & { columns?: ListColumn[]; rows?: ListRow[] }): Promise<DataList>;
  update(id: string, version: number, patch: DataListPatch): Promise<DataList>;
  /** Структура целиком. Значения удалённых колонок и не подходящие новому типу пропадают (rowsForColumns). */
  saveColumns(id: string, version: number, columns: ListColumn[]): Promise<DataList>;
  /** Новые строки с позиции at (нет — в конец). Версия не проверяется и не растёт: правки строк не конфликтуют. */
  addRows(id: string, rows: ListRow[], at?: number): Promise<DataListStamp>;
  /** Правка ячеек; несуществующие строки и колонки пропускаются. */
  setCells(id: string, edits: ListCellEdit[]): Promise<DataListStamp>;
  removeRows(id: string, rowIds: string[]): Promise<DataListStamp>;
  /**
   * Операция над всеми строками одной транзакцией: fn получает строки и колонки, отвечает, какие строки записать
   * заново и какие удалить. version — структура, по которой операцию настроили; другая — VersionConflict.
   */
  rewriteRows<R extends DataListRewrite>(id: string, version: number, fn: (rows: ListRow[], columns: ListColumn[]) => R): Promise<{ stamp: DataListStamp; result: R }>;
  /** Строка списка; null — её нет (удалили). */
  row(id: string, rowId: string): Promise<ListRow | null>;
  /** Сколько из этих строк в списке уже есть. */
  hasRows(id: string, rowIds: string[]): Promise<number>;
  setShares(id: string, shares: Share[], actorId: string, expected: number, publish: boolean): Promise<DataList>;
  remove(id: string): Promise<void>;
}

/** Сообщение пользователю в Telegram от бота-компаньона dsStalker-bot. В тексте — ни содержимого досье, ни искомых значений. */
export interface BotNotification {
  /** Простой текст без разметки, ≤ 4096 символов. */
  text: string;
  /** Кнопка-ссылка под сообщением (только https). */
  button?: { text: string; url: string };
}

/**
 * Очередь уведомлений бота: PgNotifier (таблица bot_notifications + NOTIFY), LogNotifier (без [project-db] — только
 * в журнал). Ставит в очередь и не ждёт доставки; бот отправляет сам и сам отмечает исход.
 */
export interface UserNotifier {
  notify(userId: string, msg: BotNotification): Promise<void>;
}

// ---------- Длительные задания ----------

export type TaskState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** Длительное задание (таблица tasks) без плана: план читается отдельно — он бывает в мегабайты. */
export interface Task {
  id: string;
  /** Вид задания — по нему исполнитель находит обработчик ('list-search'). */
  kind: string;
  ownerId: string;
  state: TaskState;
  /** Что зафиксировано на старте; схему знает обработчик вида. */
  params: unknown;
  /** Счётчики для страницы и точка продолжения; схему знает обработчик вида. */
  progress: unknown;
  /** Почему остановилось (failed) — по-русски, как отвечает сервер. */
  error: string | null;
  /** Сколько раз подряд задание подхватывали после падения исполнителя без продвижения. */
  attempts: number;
  /** Кто исполняет (running): «site:…» — сервер сайта, «worker:<id>:<запуск>» — внешний воркер; иначе null. */
  runner: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** У владельца уже есть незавершённое задание этого вида. */
export class TaskBusy extends Error {
  constructor() {
    super('TASK_BUSY');
  }
}

/** Задание больше не этого исполнителя: его шаг не применён. */
export class TaskLost extends Error {
  constructor() {
    super('TASK_LOST');
  }
}

/** Кто захватывает задания: сам сайт (только те, чьё site_after наступило) или воркер (личный — только задания владельца). */
export type TaskClaimer = { site: true } | { ownerId: string | null };

/** Чем закончилось задание: запись итога (TaskRepo.finish). */
export interface TaskEnd {
  state: 'done' | 'failed' | 'cancelled';
  error: string | null;
  progress: unknown;
}

/**
 * Очередь длительных заданий: adapters/postgres/tasks.ts при [project-db] (задание переживает перезапуск сервера),
 * иначе adapters/memory/tasks.ts. Исполнитель (tasks/runner.ts) берёт задание в аренду и продлевает её, пока
 * работает; задание с истёкшей арендой достаётся следующему захвату. Все записи исполнителя идут с его именем:
 * задание, которое уже перехватили, он изменить не может.
 */
export interface TaskRepo {
  /**
   * Новое задание в очереди. У владельца уже есть незавершённое этого вида — TaskBusy. siteDelayMs — через сколько
   * его может взять сам сайт (фора воркерам, по часам базы); нет — сразу.
   */
  create(t: Pick<Task, 'id' | 'kind' | 'ownerId' | 'params' | 'progress'> & { plan: unknown; siteDelayMs?: number }): Promise<Task>;
  get(id: string): Promise<Task | null>;
  /** Последнее задание владельца этого вида; null — нет или его итог убран (dismiss). */
  latest(ownerId: string, kind: string): Promise<Task | null>;
  /**
   * Захват: до limit заданий этих видов — из очереди и идущих с истёкшей арендой (такому растёт attempts) —
   * в порядке постановки. Захваченные — running с арендой на leaseMs. who — кому: сайт не берёт из очереди задания,
   * чья фора воркерам (site_after) не вышла, личный воркер берёт только задания своего владельца. prevRunner — за кем
   * задание с истёкшей арендой числилось до захвата; null — взято из очереди.
   */
  claim(runner: string, kinds: readonly string[], limit: number, leaseMs: number, who: TaskClaimer): Promise<Array<Task & { prevRunner: string | null }>>;
  /** План задания (снимок работы, записанный при создании); null — задания нет или оно завершено. */
  plan(id: string): Promise<unknown>;
  /**
   * Продлевает аренду; с progress — ещё и записывает ход (и обнуляет attempts: задание продвинулось).
   * cancel — владелец просил отменить, lost — задание больше не этого исполнителя.
   */
  beat(id: string, runner: string, leaseMs: number, progress?: unknown): Promise<'ok' | 'cancel' | 'lost'>;
  /** Идёт ли задание у этого исполнителя; в транзакции строка задания блокируется до её конца — перехватить его не успеют. */
  hold(id: string, runner: string): Promise<boolean>;
  /**
   * Итог задания; план стирается. notify — сообщение владельцу через бота: ставится в очередь вместе с итогом
   * (одной транзакцией — не теряется и не дублируется). false — задание уже не этого исполнителя, ничего не записано.
   */
  finish(id: string, runner: string, end: TaskEnd, notify?: BotNotification): Promise<boolean>;
  /**
   * Штатная остановка исполнителя: его задания возвращаются в очередь и продолжатся с записанного хода (с флагом
   * отмены — отменяются). Возвращённое задание сайт может взять сразу.
   */
  release(runner: string): Promise<void>;
  /**
   * Исполнитель отдаёт задание обратно в очередь: сам он его работу не умеет. Сайт не возьмёт его siteDelayMs, воркер —
   * сразу; attempts не обнуляется. С флагом отмены — отменяется.
   */
  requeue(id: string, runner: string, siteDelayMs: number): Promise<void>;
  /** Отмена владельцем: задание из очереди отменяется сразу (cancelled), идущему ставится флаг (requested). */
  cancel(id: string, ownerId: string): Promise<'cancelled' | 'requested' | null>;
  /** Убирает итог завершённого задания со страницы. */
  dismiss(id: string, ownerId: string): Promise<boolean>;
}

// ---------- Внешние воркеры ----------

/** Привязанный воркер dsStalkerWorker (таблица workers). Отозванные не выдаются. */
export interface WorkerRecord {
  id: string;
  /** Чьи задания исполняет; null — общий (любые). */
  ownerId: string | null;
  name: string;
  /** Что умеет (сообщает сам): 'gateway' — запросы к шлюзу. */
  capabilities: string[];
  slots: number;
  version: string | null;
  platform: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  /** Открытый ключ WireGuard; null — привязан по https, без туннеля. */
  wgPublicKey: string | null;
  /** Адрес в туннеле wgw: запросы принимаются только с него. */
  tunnelIp: string | null;
}

/** Пир интерфейса wgw: воркер или ключ входа приглашения. */
export interface WgPeer {
  publicKey: string;
  ip: string;
}

/** Что воркер сообщает о себе при подключении. */
export type WorkerInfo = Pick<WorkerRecord, 'capabilities' | 'slots' | 'version' | 'platform'>;

/** Привязки воркеров: adapters/postgres/workers.ts при [project-db], иначе adapters/memory/workers.ts. */
/** Токен API VK со значением — только внутри сервера; в браузер уходит VkTokenView (@ft/shared) с маской. */
export interface VkTokenRecord extends Omit<VkTokenView, 'tokenMask' | 'usage'> {
  token: string;
}

/** Правка токена: не заданное не меняется. Новый token сбрасывает итог прежней проверки и владельца. */
export interface VkTokenPatch {
  token?: string;
  note?: string;
  enabled?: boolean;
}

/** Нативные токены API VK (vk_tokens) — раздел администратора. Повтор токена — Conflict('VK_TOKEN_EXISTS'). */
export interface VkTokenRepo {
  list(): Promise<VkTokenRecord[]>;
  get(id: string): Promise<VkTokenRecord | null>;
  create(t: { id: string; token: string; note: string; enabled: boolean }, actorId: string): Promise<VkTokenRecord>;
  update(id: string, patch: VkTokenPatch): Promise<VkTokenRecord | null>;
  remove(id: string): Promise<boolean>;
  /** Итог проверки токена token; null — строки нет или токен в ней уже другой (итог не записан). */
  setCheck(id: string, token: string, check: VkCheck): Promise<VkTokenRecord | null>;
}

/** JWT токен API FunStat со значением — только внутри сервера; в браузер уходит FunstatTokenView (@ft/shared) с маской. */
export interface FunstatTokenRecord extends Omit<FunstatTokenView, 'tokenMask' | 'uid' | 'usage'> {
  token: string;
}

export type FunstatTokenCreate = Pick<FunstatTokenRecord, 'id' | 'token' | 'note' | 'enabled' | 'rateLimit' | 'expiresOn'>;

/** Правка токена: не заданное не меняется (expiresOn = null — снять дату). Новый token сбрасывает итог прежней проверки. */
export type FunstatTokenPatch = Partial<Omit<FunstatTokenCreate, 'id'>>;

/** JWT токены API FunStat (funstat_tokens) — раздел администратора. Повтор токена — Conflict('FUNSTAT_TOKEN_EXISTS'). */
export interface FunstatTokenRepo {
  list(): Promise<FunstatTokenRecord[]>;
  get(id: string): Promise<FunstatTokenRecord | null>;
  create(t: FunstatTokenCreate, actorId: string): Promise<FunstatTokenRecord>;
  update(id: string, patch: FunstatTokenPatch): Promise<FunstatTokenRecord | null>;
  remove(id: string): Promise<boolean>;
  /** Итог проверки токена token; null — строки нет или токен в ней уже другой (итог не записан). */
  setCheck(id: string, token: string, check: FunstatCheck): Promise<FunstatTokenRecord | null>;
}

export interface WorkerRepo {
  /** Адрес tunnelIp уже занят — Conflict('TUNNEL_IP'); ключ у другого действующего воркера — Conflict('WG_KEY'). */
  create(w: { id: string; ownerId: string | null; name: string; secretHash: string; createdBy: string; wgPublicKey?: string; tunnelIp?: string }): Promise<WorkerRecord>;
  get(id: string): Promise<WorkerRecord | null>;
  /** Действующий воркер с этим адресом в туннеле (прокси шлюза: токен владельца задания есть, секрета воркера нет). */
  byTunnelIp(ip: string): Promise<WorkerRecord | null>;
  /** Пиры wgw: действующие воркеры с ключом и отозванные не раньше revokedWithinMs назад (им ещё отвечают 401). */
  wgPeers(revokedWithinMs: number): Promise<WgPeer[]>;
  /** Для проверки секрета запроса воркера. */
  auth(id: string): Promise<(WorkerRecord & { secretHash: string }) | null>;
  /** Воркер обратился: last_seen_at = сейчас; с info — ещё и то, что он о себе сообщил. */
  seen(id: string, info?: WorkerInfo): Promise<void>;
  /** Воркеры пользователя; withShared — и общие (их видит администратор). */
  list(ownerId: string, withShared: boolean): Promise<WorkerRecord[]>;
  /** Отзыв привязки; false — такого действующего воркера нет. */
  revoke(id: string): Promise<boolean>;
  /** Есть ли на связи (обращался не позже withinMs назад) воркер с этой возможностью, которому можно отдать задание владельца: его личный или общий. */
  online(ownerId: string, capability: string, withinMs: number): Promise<boolean>;
}

export type WriteScope =
  | { kind: 'import'; ownerId: string; dossiers: string[]; investigations: string[] }
  | { kind: 'item'; id: string }
  | { kind: 'lists'; ids: string[]; userId: string; enqueue?: boolean }
  /** Свой поиск и задание, которое в него пишет. */
  | { kind: 'search'; userId: string };

export interface Deps {
  transientSearches?: import('./adapters/postgres/transient-searches.ts').TransientSearches;
  uploads?: import('./adapters/postgres/uploads.ts').PgUploads;
  pairings: import('./adapters/worker-pairings.ts').WorkerPairings | import('./adapters/worker-pairings.ts').PgWorkerPairings;
  authGuard: import('./auth-guard.ts').AuthGuard;
  close?: () => Promise<void>;
  /** Репозитории внутри callback используют одну транзакцию. */
  atomic<T>(scope: WriteScope, work: (d: Deps) => Promise<T>): Promise<T>;
  /** При [config] auth = none | password-sha256 — SoloBridge (без бота, подписка не проверяется). */
  bot: BotBridge;
  /** Уведомления через бота; в соло-режимах бота нет — null. */
  notifier: UserNotifier | null;
  /** Пул токенов API VK: через него идут все запросы сервера к api.vk.com. */
  vk: VkPool;
  /** Пул JWT токенов API FunStat: через него идут все запросы сервера к FunStat. */
  funstat: FunstatPool;
  /** Последняя активность пользователей; без [project-db] не ведётся — null. */
  activity: ActivityRepo | null;
  /** Единственный пользователь соло-режима ([config] user-tg-id); при входе через бота — null. */
  soloUserId: string | null;
  gateway: SearchGateway;
  /** [scanstore-api] enabled = false — null: сканы не показываются. */
  scans: ScanStore | null;
  /** [photostore-api] enabled = false — null: фотографии не показываются. */
  photos: PhotoStore | null;
  /** [config] site-archive = false — null: архивов страниц нет. */
  siteArchive: SiteArchiver | null;
  /** Google Диск для архивов: есть вместе с siteArchive; без [google-drive] client-id — имитация. */
  drive: DriveStorage | null;
  driveAccounts: DriveAccountRepo;
  /** Учёт хранилища архивов на сервере; сами файлы — archive/store.ts ([userstorage] store-dir). */
  archiveStore: ArchiveStoreRepo;
  users: UserRepo;
  sessions: SessionRepo;
  searches: SearchRepo;
  dossiers: DossierRepo;
  investigations: InvestigationRepo;
  tags: TagRepo;
  relations: RelationRepo;
  lists: DataListRepo;
  tasks: TaskRepo;
  workers: WorkerRepo;
  vkTokens: VkTokenRepo;
  funstatTokens: FunstatTokenRepo;
  guests: GuestRepo;
}

/** Конфликт версий (оптимистичная блокировка) — роутер превращает в CONFLICT. */
export class VersionConflict extends Error {
  constructor(public readonly current: number) {
    super('VERSION_CONFLICT');
  }
}

/** Конфликт с машиночитаемым кодом (TAG_EXISTS, RELATION_TYPE_EXISTS…) — роутер превращает в CONFLICT. */
export class Conflict extends Error {}

/** Тег с таким текстом уже есть в словаре пользователя. */
export class TagExists extends Conflict {
  constructor() {
    super('TAG_EXISTS');
  }
}
