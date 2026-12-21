// Архивы страниц ссылок досье: служба RuLeaks.ArchiveBox снимает страницу в PDF и/или веб-архив WACZ.
// Здесь — общее для сервера (routers/siteArchive.ts, archive/*) и браузера: форматы и вид задания.

/** pdf — печать страницы браузером; wacz — веб-архив (WARC в ZIP) для просмотра «как в браузере». */
export const ARCHIVE_FORMATS = ['pdf', 'wacz'] as const;
export type ArchiveFormat = (typeof ARCHIVE_FORMATS)[number];

export const ARCHIVE_FORMAT_LABELS: Record<ArchiveFormat, string> = {
  pdf: 'PDF',
  wacz: 'Веб-архив (WACZ)',
};

export const ARCHIVE_FORMAT_EXT: Record<ArchiveFormat, string> = { pdf: 'pdf', wacz: 'wacz' };

/** pending — ещё не начат; running — снимается; ok — файл готов; failed — не получился; skipped — служба пропустила. */
export type ArchivePartStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped';

export interface ArchivePartView {
  format: ArchiveFormat;
  status: ArchivePartStatus;
  /** Что сказала служба о неудаче (текст плагина, по-английски) — для подсказки. */
  error: string | null;
  size: number | null;
  sha256: string | null;
}

/**
 * queued — служба ещё не взяла страницу; capturing — Chrome открыл и снимает; finishing — файлы проверяются.
 * done — готово (хотя бы один формат ok); failed — ни один формат не получился или ошибка службы; cancelled — отменено.
 */
export type ArchiveJobState = 'queued' | 'capturing' | 'finishing' | 'uploading' | 'done' | 'failed' | 'cancelled';

export const ARCHIVE_JOB_ACTIVE: readonly ArchiveJobState[] = ['queued', 'capturing', 'finishing', 'uploading'];

/**
 * Сохранение на Google Диск: none — не сохранялось (Диск не подключён); uploading — идёт; saved — файлы на Диске и
 * запись в досье (archiveId — LinkArchive.id); failed — не удалось (error — код).
 */
export interface ArchiveDriveView {
  status: 'none' | 'uploading' | 'saved' | 'failed';
  error: string | null;
  archiveId: string | null;
}

/**
 * Куда сохранить снятый архив: download — никуда (файлы ждут скачивания keep-min), server — в хранилище сервера
 * (в счёт квоты пользователя), drive — на Google Диск пользователя, worker — в подпапку dsStalker папки файлов своего
 * воркера (workerFiles.ts; открывается, пока воркер на связи).
 */
export const ARCHIVE_TARGETS = ['download', 'server', 'drive', 'worker'] as const;
export type ArchiveTarget = (typeof ARCHIVE_TARGETS)[number];

/**
 * Хранилище сервера для пользователя: off — на сервере не настроено ([userstorage] store-dir); denied — квота 0
 * (должен разрешить администратор); ok — можно сохранять. used / quota — байты.
 */
export interface ArchiveStoreView {
  state: 'off' | 'denied' | 'ok';
  used: number;
  quota: number;
}

/** Общие настройки хранилища сервера (байты). totalLimit = 0 — без общего предела. */
export interface ArchiveStoreSettings {
  /** Квота пользователя без своей квоты; 0 — хранение на сервере запрещено, пока администратор не разрешит. */
  defaultQuota: number;
  totalLimit: number;
  /** Сколько свободного места на томе должно оставаться после сохранения. */
  minFree: number;
}

/** Самая большая квота и предел, которые принимает сервер: 1 ТиБ. */
export const ARCHIVE_STORE_MAX_BYTES = 1024 ** 4;

/** Строка таблицы «Хранилище архивов» раздела администратора. quota = null — квота по умолчанию. */
export interface ArchiveStoreUserRow {
  userId: string;
  tgId: string;
  displayName: string;
  username: string | null;
  quota: number | null;
  used: number;
  files: number;
  /** Последнее сохранение (ISO). */
  lastAt: string | null;
}

/** Вкладка «Хранилище архивов»: настройки, занятое место и пользователи. disk — том каталога; null — узнать не удалось. */
export interface ArchiveStoreAdminView {
  /** Каталог задан и доступен ([userstorage] store-dir). */
  available: boolean;
  settings: ArchiveStoreSettings;
  used: number;
  files: number;
  disk: { free: number; total: number } | null;
  users: ArchiveStoreUserRow[];
}

/** Сколько свободного места на томе хранилища квоты не должны обещать: 20 ГиБ остаются серверу. */
export const STORE_QUOTA_RESERVE_BYTES = 20 * 1024 ** 3;

/**
 * Сколько места квоты ещё обещают пользователям: сумма незанятых частей квот (у кого своей квоты нет — квота по
 * умолчанию). Уже занятое не считается: оно вычтено из свободного места на томе.
 */
export function storePromisedBytes(users: readonly Pick<ArchiveStoreUserRow, 'quota' | 'used'>[], defaultQuota: number): number {
  return users.reduce((sum, u) => sum + Math.max(0, (u.quota ?? defaultQuota) - u.used), 0);
}

/**
 * Можно ли выдать такие квоты: обещанное не больше свободного места на томе минус STORE_QUOTA_RESERVE_BYTES.
 * Уменьшать обещанное можно всегда (before — сколько обещано сейчас), иначе при заполненном томе квоту было бы
 * не снизить. free = null — место на томе неизвестно, проверки нет.
 */
export function storeQuotaFits(after: number, before: number, free: number | null): boolean {
  return free === null || after <= before || after <= Math.max(0, free - STORE_QUOTA_RESERVE_BYTES);
}

/** Подключение Google Диска пользователя. demo — имитация (Диск в памяти сервера). */
export interface DriveStatusView {
  connected: boolean;
  email: string | null;
  demo: boolean;
  folderName: string;
}

/**
 * Канал выхода службы (RuLeaks.ArchiveBox, его docs/ARCHITECTURE.md §6 «Каналы выхода»): через какой выходной узел
 * браузер службы открывает страницу — сайт видит адрес узла, а не сервера. name — имя в службе, label — для людей.
 */
export interface ArchiveChannelRef {
  name: string;
  label: string;
}

/** Канал в списке выбора: default — канал службы по умолчанию; up — прокси узла отвечает (иначе захват не получится). */
export interface ArchiveChannelView extends ArchiveChannelRef {
  default: boolean;
  up: boolean;
}

export const ARCHIVE_CHANNEL_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface ArchiveJobView {
  id: string;
  dossierId: string;
  itemId: string;
  url: string;
  formats: ArchiveFormat[];
  /**
   * «Открыть с сервера»: только WACZ, сразу в плеер, на Диск и в досье не сохраняется, файлы удаляются при закрытии
   * плеера. Для ссылок, которые открываются только с адреса сервера.
   */
  preview: boolean;
  /** Канал выхода захвата; null — у службы нет каналов (страница открыта с адреса сервера). */
  channel: ArchiveChannelRef | null;
  state: ArchiveJobState;
  startedAt: string;
  finishedAt: string | null;
  /** До какого времени файлы можно скачать (потом удаляются из службы). */
  expiresAt: string | null;
  parts: ArchivePartView[];
  /** Код ошибки задания (ARCHIVE_TIMEOUT, ARCHIVE_UNAVAILABLE, …) — текст в apps/web/src/lib/errors.ts. */
  error: string | null;
  /** Сохранение архива (на Диск, в хранилище сервера или в папку воркера — target). */
  drive: ArchiveDriveView;
  /** Куда архив сохранён или сохраняется; null — никуда (пока). */
  target: 'server' | 'drive' | 'worker' | null;
}

export const isArchiveActive = (s: ArchiveJobState) => ARCHIVE_JOB_ACTIVE.includes(s);

// ---------- Готовый WACZ, снятый другим сервисом ----------

/**
 * Откуда подключён готовый веб-архив: upload — загружен с компьютера в хранилище сервера (в счёт квоты);
 * drive-link — файл Google Диска, открытый «всем, у кого есть ссылка» (сервер читает его оттуда при каждом просмотре);
 * worker — файл из папки своего воркера (workerFiles.ts; сервер читает его через туннель, пока воркер на связи).
 */
export const WACZ_SOURCES = ['upload', 'drive-link', 'worker'] as const;
export type WaczSource = (typeof WACZ_SOURCES)[number];

/** Самый большой подключаемый WACZ — и загрузка, и ссылка (видео в архиве бывает большим). */
export const WACZ_ATTACH_MAX_BYTES = 1024 ** 3;
/** Из папки воркера файл не копируется (сайт читает его кусками), поэтому предел больше. */
export const WORKER_WACZ_MAX_BYTES = 16 * 1024 ** 3;

/** Загрузка WACZ с компьютера: POST /user-files/wacz/<досье>/<ссылка>, тело — сам файл (nginx: location /user-files/). */
export const WACZ_UPLOAD_PATH = '/user-files/wacz';

/** Подключение по ссылке Google Диска или из папки воркера идёт на сервере (чтение и проверка файла): его состояние. */
export interface WaczAttachView {
  id: string;
  state: 'running' | 'done' | 'failed';
  /** Скачано байт и сколько всего (если Google сообщил размер). */
  bytes: number;
  total: number | null;
  /** Код ошибки (WACZ_*, DRIVE_LINK_*, ARCHIVE_*) — текст в apps/web/src/lib/errors.ts. */
  error: string | null;
  archiveId: string | null;
}

/** Ссылка на файл Google Диска для просмотра в браузере (у записи с storage = 'drive-link'). */
export const publicDriveViewUrl = (id: string, resourceKey?: string | null) =>
  `https://drive.google.com/file/d/${encodeURIComponent(id)}/view${resourceKey ? `?resourcekey=${encodeURIComponent(resourceKey)}` : ''}`;

/**
 * Ссылка на файл Google Диска для подключения готового WACZ: drive.google.com/file/d/<id>/…, …/open?id=,
 * …/uc?id=, drive.usercontent.google.com/download?id=. Папки и документы Google не подходят — null.
 * resourceKey — ключ ресурса у старых файлов, открытых по ссылке (параметр resourcekey).
 */
export function parsePublicDriveLink(raw: string): { id: string; resourceKey: string | null } | null {
  const q = raw.trim();
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(q) ? q : `https://${q}`);
  } catch {
    return null;
  }
  if (!/^(drive|docs|drive\.usercontent)\.google\.com$/i.test(u.hostname)) return null;
  const byPath = /^\/file(?:\/u\/\d+)?\/d\/([\w-]+)/.exec(u.pathname)?.[1];
  const byParam = /^\/(open|uc|download)\/?$/.test(u.pathname) ? u.searchParams.get('id') : null;
  const id = byPath ?? byParam;
  if (!id || !/^[\w-]{10,128}$/.test(id)) return null;
  const key = u.searchParams.get('resourcekey') ?? u.searchParams.get('resourceKey');
  return { id, resourceKey: key && /^[\w-]{1,128}$/.test(key) ? key : null };
}

/**
 * Метаданные WACZ для окна «Сведения об архиве» (siteArchive.waczMeta): datapackage.json из корня архива, его
 * подпись (datapackage-digest.json) и список страниц (pages/pages.jsonl). Всё — данные чужого файла: строки
 * показываются как текст, ссылки — как текст, не как переходы.
 */
export interface WaczMetaView {
  title: string | null;
  description: string | null;
  software: string | null;
  created: string | null;
  modified: string | null;
  waczVersion: string | null;
  mainPageUrl: string | null;
  mainPageDate: string | null;
  /** Прочие простые поля datapackage.json (строки, числа) — как есть. */
  extra: Array<{ key: string; value: string }>;
  /**
   * Файлы по списку datapackage.json: check — есть ли такой элемент в ZIP и совпадает ли размер (ok / missing / size).
   * Содержимое (sha256) здесь не пересчитывается — это чтение архива целиком, отдельная проверка (WaczVerifyView).
   */
  resources: Array<{ path: string; bytes: number | null; hash: string | null; check: 'ok' | 'missing' | 'size' }>;
  /** Элементов в ZIP и размер файла. */
  entries: number;
  size: number;
  /** datapackage-digest.json; null — его нет (архив не подписан). */
  digest: null | {
    /** sha256 datapackage.json совпал с записанным в digest. */
    hashOk: boolean;
    /** Подпись (signedData); null — нет. */
    signed: null | {
      /**
       * Подпись проверена открытым ключом из того же файла: true — datapackage.json не менялся после подписи этим
       * ключом; false — не сходится; null — проверить нечем (неизвестный формат ключа или подписи).
       */
      valid: boolean | null;
      created: string | null;
      software: string | null;
      /** Подпись доменом (сертификат домена) — иначе ключ анонимный, созданный браузером. */
      domain: string | null;
      /** Отпечаток открытого ключа: sha256 от его DER, hex. */
      keyFingerprint: string | null;
    };
  };
  /** Страницы архива; null — pages/pages.jsonl нет или он слишком велик. */
  pages: null | { total: number; list: Array<{ url: string; title: string | null; ts: string | null }> };
  /** Сами файлы JSON (с отступами), для вкладки «Как в файле»; обрезаны до WACZ_META_RAW_MAX. */
  raw: { datapackage: string; digest: string | null };
}

/** Больше этого JSON-текст на вкладке «Как в файле» обрезается. */
export const WACZ_META_RAW_MAX = 64 * 1024;
/** Сколько страниц архива показывать в окне сведений. */
export const WACZ_META_PAGES_MAX = 200;

/**
 * Проверка sha256 файлов WACZ (siteArchive.waczVerify): каждый файл из resources в datapackage.json читается целиком
 * и его sha256 сверяется с записанным — шаг 1 проверки по спецификации WACZ Signing and Verification. Идёт фоном,
 * страница опрашивает состояние.
 */
export interface WaczVerifyView {
  id: string;
  state: 'running' | 'done' | 'failed';
  /** Прочитано байт из total (сжатые размеры проверяемых файлов). */
  bytes: number;
  total: number;
  /** Код ошибки (WACZ_NOT_WACZ, ARCHIVE_FILE_GONE, DRIVE_LINK_*, ARCHIVE_CANCELLED…), только при failed. */
  error: string | null;
  /**
   * По файлам из resources, в их порядке: ok — sha256 совпал, bad — не совпал (или файл обрывается), missing — нет в
   * архиве, skipped — хеш не записан или не sha256. Пусто, пока проверка идёт.
   */
  files: Array<{ path: string; result: 'ok' | 'bad' | 'missing' | 'skipped' }>;
}

/** Как печатать страницу WACZ в PDF: a4 — листами A4, single — одной длинной страницей (очень длинная — всё равно A4). */
export const WACZ_PDF_LAYOUTS = ['a4', 'single'] as const;
export type WaczPdfLayout = (typeof WACZ_PDF_LAYOUTS)[number];

/** Самый большой PDF, который сайт примет от службы (байт). */
export const WACZ_PDF_MAX_BYTES = 100 * 1024 * 1024;

/**
 * PDF из WACZ сохранённого архива (siteArchive.waczPdf): служба архивации печатает главную страницу архива, сайт
 * добавляет PDF в ту же запись (LinkArchive.files) — в хранилище сервера в счёт квоты заказавшего или на его Google
 * Диск. In-memory, страница опрашивает состояние. queued — ждёт службы (печать идёт по одной), running — служба
 * печатает, saving — PDF сохраняется.
 */
export interface WaczPdfView {
  id: string;
  archiveId: string;
  state: 'queued' | 'running' | 'saving' | 'done' | 'failed';
  /** Код ошибки (WACZ_PDF_*, STORE_*, DRIVE_*, ARCHIVE_*), только при failed. */
  error: string | null;
  /** Страниц в готовом PDF. */
  pages: number | null;
  /** Куда сохранён: server — хранилище сервера, drive — Google Диск. */
  saved: 'server' | 'drive' | 'worker' | null;
}
