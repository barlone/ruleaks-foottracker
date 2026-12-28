import { z } from 'zod';
import { mediaUrlOk } from './media.ts';
import { WORKER_PATH_MAX, isWorkerPath } from './workerFiles.ts';

// Общие Zod-схемы предметной области. Источник истины для tRPC-ввода на сервере,
// типов на фронте и (в будущем) для проверки JSONB-колонок перед записью в БД.

export const Id = z.string().min(1).max(64);

// ---------- Доступ ----------

/**
 * private — только владелец, shared — ещё и список доступа, public — вдобавок любой, у кого есть ссылка /p/<токен>
 * (publicLink.ts): без входа, только просмотр. DossierVisibility — у досье и списков.
 */
export const DossierVisibility = z.enum(['private', 'shared', 'public']);
export const InvestigationVisibility = z.enum(['private', 'shared', 'public']);
export const ShareRole = z.enum(['viewer', 'editor']);

export const Share = z.object({
  userId: Id,
  displayName: z.string(),
  role: ShareRole,
});

// ---------- Оценка источника (Admiralty / NATO System) ----------
// Надёжность источника A–F и достоверность сведений 1–6 — стандарт HUMINT-оценки.

export const SourceReliability = z.enum(['A', 'B', 'C', 'D', 'E', 'F']);
export const InfoCredibility = z.enum(['1', '2', '3', '4', '5', '6']);

export const RELIABILITY_LABELS: Record<z.infer<typeof SourceReliability>, string> = {
  A: 'Полностью надёжен',
  B: 'Обычно надёжен',
  C: 'Довольно надёжен',
  D: 'Обычно ненадёжен',
  E: 'Ненадёжен',
  F: 'Нельзя оценить',
};
export const CREDIBILITY_LABELS: Record<z.infer<typeof InfoCredibility>, string> = {
  '1': 'Подтверждено',
  '2': 'Вероятно верно',
  '3': 'Возможно верно',
  '4': 'Сомнительно',
  '5': 'Маловероятно',
  '6': 'Нельзя оценить',
};

/** Происхождение сведений. Есть у каждого элемента досье и каждого факта. */
export const Source = z.object({
  kind: z.enum(['search', 'url', 'manual', 'humint', 'document']),
  /** search: id сохранённого снимка поиска; url: адрес; humint: псевдоним источника. */
  ref: z.string().max(2048).optional(),
  note: z.string().max(2000).optional(),
  reliability: SourceReliability.default('F'),
  credibility: InfoCredibility.default('6'),
  capturedAt: z.string().max(40), // ISO
});

// ---------- Пользователь и его доступ ----------

export const Access = z.object({
  active: z.boolean(),
  unlimited: z.boolean(),
  until: z.string().nullable(),
  /** Причина отказа словами для пользователя, если active=false. */
  reason: z.string().nullable(),
});

// В users.settings (jsonb) лежат только ключи со значением не по умолчанию: новая настройка не требует миграции,
// а смена значения по умолчанию доходит до всех, кто его не менял. Сайту настройки приходят всегда полными.

export const Theme = z.enum(['dark', 'light']);

/** Язык интерфейса (apps/web/src/lib/i18n.ts). Отчёты PDF/Excel и сами данные не переводятся. */
export const Lang = z.enum(['ru', 'en', 'uk']);

/** Сколько наборов параметров «Поиска списком» хранит пользователь и предел размера одного набора (JSON, знаков). */
export const LIST_SEARCH_PRESETS_MAX = 30;
export const LIST_SEARCH_PRESET_MAX_JSON = 16_000;

/**
 * Сохранённые параметры «Поиска списком» — личные, лежат в настройках пользователя. params — запрос на запуск
 * (ListSearchRequest) на момент сохранения. Здесь он не разбирается: сервер его только хранит, а запуск поиска
 * проверяет запрос сам; набор, который перестал подходить под схему запроса, не ломает остальные настройки —
 * страница покажет его устаревшим (listPresetParams в listSearch.ts).
 */
export const ListSearchPreset = z.object({
  id: Id,
  title: z.string().trim().min(1).max(80),
  savedAt: z.string().max(40),
  params: z.record(z.string(), z.unknown()).refine((p) => JSON.stringify(p).length <= LIST_SEARCH_PRESET_MAX_JSON, 'PRESET_TOO_LARGE'),
});

/** Сколько шаблонов структуры списков хранит пользователь. */
export const LIST_TEMPLATES_MAX = 50;

/**
 * Шаблон структуры списка — личный, лежит в настройках пользователя: названия и типы колонок, без их id и данных.
 * Тип здесь не сверяется со справочником: исчезнувший тип не должен сбросить весь ключ настроек — такие колонки
 * отбрасывает listTemplateColumns (lists.ts).
 */
export const ListTemplate = z.object({
  id: Id,
  title: z.string().trim().min(1).max(80),
  savedAt: z.string().max(40),
  columns: z.array(z.object({ title: z.string().trim().max(64), type: z.string().min(1).max(32) })).min(1).max(50),
});

/** Новая настройка = поле здесь + значение в DEFAULT_USER_SETTINGS. */
export const UserSettings = z.object({
  theme: Theme,
  lang: Lang,
  listSearchPresets: z.array(ListSearchPreset).max(LIST_SEARCH_PRESETS_MAX),
  listTemplates: z.array(ListTemplate).max(LIST_TEMPLATES_MAX),
  /** Подробная диагностика в журнал сервера. Включает администратор (admin.setDiag), не сам пользователь. */
  diag: z.boolean(),
  /**
   * Непросмотренные изменения имени / ника / телефона отслеживаемых пользователей Telegram: ID → когда изменилось.
   * Шлюз сообщает о них один раз (trackings.check), поэтому помнит сайт. Пишет только сервер (trackings/changes.ts).
   */
  trackedAttrs: z.record(z.string(), z.string()),
  /** О каких изменениях в отслеживаниях пользователь уже знает (видел на странице или получил сообщение бота). Пишет сервер. */
  trackedKnown: z.record(z.string(), z.string()),
});

/**
 * Изменение настроек самим пользователем: только переданные ключи, остальные остаются как есть.
 * diag сюда не входит — его меняет только администратор; trackedAttrs и trackedKnown ведёт сам сервер.
 */
export const UserSettingsPatch = UserSettings.omit({ diag: true, trackedAttrs: true, trackedKnown: true }).partial().strict();

export const User = z.object({
  id: Id,
  tgId: z.string(),
  displayName: z.string(),
  username: z.string().nullable(),
  access: Access,
  settings: UserSettings,
});

// ---------- Теги ----------
// Тексты тегов общие для всех (таблица tag_texts), словарь у каждого свой: тег = текст + цвет фона.
// Объект ссылается на тег из словаря того, кто его поставил.

/** Фон тегов на выбор; можно указать и любой свой цвет. */
export const TAG_COLORS = [
  '#2ee0ac', '#1fb98c', '#6cb8ff', '#3b82f6', '#a78bfa', '#e879f9',
  '#ff5c7a', '#ff8a4c', '#ffc85c', '#a3e635', '#94a3b8', '#3f4a47',
] as const;
export const DEFAULT_TAG_COLOR = TAG_COLORS[0];

/** Текст тега: без ведущих «#», пробелы схлопнуты, всегда заглавными. */
export const normalizeTagText = (s: string) => s.replace(/^[#\s]+/, '').replace(/\s+/g, ' ').trim().toUpperCase();

export const TagText = z.string().transform(normalizeTagText).pipe(z.string().min(1).max(64));
export const TagColor = z.string().regex(/^#[0-9a-f]{6}$/i).transform((s) => s.toLowerCase());

export const Tag = z.object({
  id: Id,
  /** Владелец словаря, из которого тег; править тег может только он. */
  ownerId: Id,
  text: z.string(),
  color: z.string(),
});

// ---------- Связи между персонами ----------
// Типы связей — словарь как у тегов: тексты общие, тип виден автору; предопределённые (ownerId = null) — всем.

/** Текст типа связи: пробелы схлопнуты, всегда в нижнем регистре. */
export const normalizeRelationText = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

export const RelationText = z.string().transform(normalizeRelationText).pipe(z.string().min(1).max(64));
export const RelationNote = z.string().trim().max(500);

export const RelationType = z.object({
  id: Id,
  /** null — предопределённый тип. */
  ownerId: Id.nullable(),
  text: z.string(),
});

/**
 * Связь «досье → досье» одного типа; показывается в обоих досье. Тип общий, пояснение — своё у каждой стороны:
 * fromNote видно в досье fromId («сын»), toNote — в досье toId («отец»).
 */
export const DossierRelation = z.object({
  id: Id,
  fromId: Id,
  toId: Id,
  typeId: Id,
  typeText: z.string(),
  fromNote: z.string().nullable(),
  toNote: z.string().nullable(),
  createdAt: z.string(),
});

// ---------- Досье ----------

export const DossierKind = z.enum(['person', 'group']);

const itemBase = {
  id: Id,
  // Колонка integer: число за её пределами база отвергла бы ошибкой сервера.
  position: z.number().int().min(-2_000_000_000).max(2_000_000_000),
  source: Source.optional(),
  createdAt: z.string().max(40),
};

export const AttributeItem = z.object({
  ...itemBase,
  type: z.literal('attribute'),
  /** Ключ из LEAK_FIELDS или произвольный. */
  key: z.string().max(64),
  label: z.string().max(128),
  value: z.string().max(4000),
  /** Цветная метка пользователя (квадрат в строке атрибута); в файл экспорта и PDF не попадает. */
  color: TagColor.optional(),
  /**
   * Связанная пара: id родительского атрибута того же досье (ФИО + дата рождения, паспорт + кем выдан).
   * Один уровень: родитель сам не подчинённый. Показывается сразу под родителем; в экспорт и PDF не попадает.
   */
  parentId: Id.optional(),
});

export const Platform = z.enum(['vk', 'telegram', 'ok', 'instagram', 'facebook', 'x', 'youtube', 'web', 'other']);

/**
 * Внешняя ссылка, которую интерфейс показывает как <a href>: только абсолютный http(s)-адрес.
 * Схемы javascript:, data: и прочие не принимаются ни от интерфейса, ни из файла импорта.
 */
export const HttpUrl = z.string().max(2048).refine((s) => {
  if (!/^https?:\/\//i.test(s) || /[\s\\\u0000-\u001f\u007f]/.test(s)) return false;
  try {
    const parsed = new URL(s);
    return !!parsed.hostname && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}, 'Нужна ссылка вида https://…');

/**
 * Снимок страницы по ссылке: встроенная картинка (data URL, в лимитах media.ts) и календарная дата, на которую
 * страница так выглядела (ГГГГ-ММ-ДД, «по состоянию на …»).
 */
export const LinkShot = z.object({
  url: z.string().max(1_500_000).regex(/^data:image\/(png|jpeg|webp);base64,/),
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/**
 * Архив страницы, сохранённый на Google Диск того, кто его снял (by), или в хранилище сервера (storage = 'server'):
 * PDF и/или WACZ (siteArchive.ts). Записи ведёт только сервер (routers/siteArchive.ts, archive/save.ts) — из правок
 * досье в браузере они не принимаются, иначе редактор подставил бы чужой файл.
 */
export const LinkArchiveFile = z.object({
  format: z.enum(['pdf', 'wacz']),
  /** Файл на Google Диске (storage = 'drive'). */
  driveFileId: z.string().regex(/^[\w-]{1,128}$/).optional(),
  /** Файл в хранилище сервера (storage = 'server'): archive_store_files.id. */
  storeId: Id.optional(),
  /**
   * Чужой файл Google Диска, открытый по ссылке «всем» (storage = 'drive-link'): подключённый готовый WACZ. Сервер
   * читает его без входа в Google; удалить или изменить его может только владелец — размер и sha256 сверяются.
   */
  publicDriveId: z.string().regex(/^[\w-]{10,128}$/).optional(),
  /**
   * Файл в папке воркера того, кто подключил архив (storage = 'worker'): workers.id и путь от корня папки. Сервер
   * читает его через туннель, пока воркер на связи; файл остаётся у пользователя — размер и sha256 сверяются.
   */
  workerId: Id.optional(),
  workerPath: z.string().max(WORKER_PATH_MAX).refine((p) => isWorkerPath(p)).optional(),
  /** Имя воркера на момент подключения — для подписи «на компьютере …». */
  workerName: z.string().max(64).optional(),
  /**
   * Файл сохранил сам сайт (снятый архив, «На компьютере с воркером») в подпапку dsStalker воркера: сайт удаляет его
   * вместе с записью. Нет — файл пользователя (подключённый готовый WACZ): его сайт только читает.
   */
  workerSaved: z.literal(true).optional(),
  /** Ключ ресурса файла по ссылке (resourcekey у старых файлов Диска). */
  publicDriveKey: z.string().regex(/^[\w-]{1,128}$/).optional(),
  name: z.string().max(256),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const LinkArchive = z.object({
  id: Id,
  /** Когда снят (ISO). */
  at: z.string().max(40),
  /** Адрес снятой страницы. Нет — страница ссылки: запись старая, а адрес ссылки с тех пор не меняли. */
  url: z.string().max(4096).optional(),
  /** Кто снял архив: его Диск или его квота в хранилище сервера. */
  by: Id,
  /**
   * Где лежат файлы; нет — на Google Диске (записи до появления хранилища сервера). drive-link — по общедоступной
   * ссылке чужого Диска, worker — в папке воркера того, кто подключил (подключённый готовый WACZ). PDF, сделанный
   * потом из WACZ, может лежать в другом месте: у каждого файла — свои поля места.
   */
  storage: z.enum(['drive', 'server', 'drive-link', 'worker']).optional(),
  /**
   * Архив снят не службой сайта, а подключён готовым WACZ: upload — загружен с компьютера, drive-link — по ссылке
   * Google Диска, worker — из папки воркера. Нет — снят службой архивации. at и url тогда — из самого WACZ (datapackage.json), если он их знает.
   */
  origin: z.enum(['upload', 'drive-link', 'worker']).optional(),
  /** Главная страница внутри подключённого WACZ (mainPageURL из datapackage.json) — с неё плеер открывает архив. */
  pageUrl: z.string().max(4096).regex(/^https?:\/\//i).optional(),
  byName: z.string().max(256).optional(),
  files: z.array(LinkArchiveFile).min(1).max(2),
  /** Канал выхода службы, через который снята страница (ArchiveChannelRef); нет — с адреса сервера. */
  channel: z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/), label: z.string().max(128) }).optional(),
});

/** Архивы ссылки, у которой меняют адрес: каждый помнит страницу, с которой снят. */
export const archivesOf = (archives: z.infer<typeof LinkArchive>[] | undefined, url: string) => archives?.map((a) => ({ ...a, url: a.url ?? url }));

export const LinkItem = z.object({
  ...itemBase,
  type: z.literal('link'),
  url: HttpUrl,
  title: z.string().max(256).optional(),
  platform: Platform.default('web'),
  /**
   * Раздел досье: social (и без значения) — «Соцсети», страница самой персоны; web — «Ссылки», внешний сайт
   * (статья, реестр, упоминание).
   */
  kind: z.enum(['social', 'web']).optional(),
  /** Снимки страницы — у ссылок раздела «Ссылки». */
  shots: z.array(LinkShot).max(30).optional(),
  /** Архивы страницы на Google Диске (новые — в конце). Только сервер. */
  archives: z.array(LinkArchive).max(50).optional(),
});

/**
 * Встраиваемый плеер Гугл-диска — единственный адрес, который сайт открывает в iframe (web: drivePreviewUrl).
 * Любой другой адрес в общем досье встроил бы чужую страницу в интерфейс сайта (например, поддельную форму входа).
 */
export const DRIVE_EMBED_RE = /^https:\/\/drive\.google\.com\/file\/d\/[\w-]{10,}\/preview$/;

const MEDIA_URL_MESSAGE = 'Встроить можно только изображение или PDF; внешний адрес HTTPS — не длиннее 2048 символов и без пробелов';

export const MediaItem = z.object({
  ...itemBase,
  type: z.literal('media'),
  mediaId: Id,
  /**
   * Изображение или документ: внешний адрес либо встроенный файл (data URL — только картинка или PDF, media.ts).
   * У видео и PDF с Гугл-диска здесь миниатюра.
   */
  url: z.string().refine(mediaUrlOk, MEDIA_URL_MESSAGE),
  /** Миниатюра (интерфейс её не показывает; есть в файле экспорта). Те же правила и те же лимиты, что у url. */
  thumbUrl: z.string().refine(mediaUrlOk, MEDIA_URL_MESSAGE).optional(),
  caption: z.string().max(1000).optional(),
  album: z.string().max(128).optional(),
  /** Видео: адрес встраиваемого плеера для iframe (Гугл-диск …/preview); url тогда — кадр или миниатюра. */
  embedUrl: z.string().max(2048).regex(DRIVE_EMBED_RE, 'Встроить можно только плеер Гугл-диска').optional(),
  /** Документ PDF (встроенный файл или файл Гугл-диска с плеером в embedUrl) — в сетке плитка документа, а не картинка. */
  format: z.literal('pdf').optional(),
});

export const NoteItem = z.object({
  ...itemBase,
  type: z.literal('note'),
  markdown: z.string().max(100_000),
  /** Заметка свёрнута до первой строки. Только вид в интерфейсе: в экспорт и PDF не попадает. */
  collapsed: z.boolean().optional(),
});

export const SnapshotItem = z.object({
  ...itemBase,
  type: z.literal('snapshot'),
  searchId: Id,
  section: z.enum(['attr', 'tg', 'fuzzy', 'geo']).default('attr'),
  kind: z.string().max(64),
  query: z.string().max(4000),
  deep: z.boolean(),
  summary: z.string().max(4000),
});

/** Активность в соцсетях: свой пост, комментарий, ответ на чужое сообщение, реакция. */
export const PostKind = z.enum(['post', 'comment', 'reply', 'reaction']);

export const POST_KIND_LABELS: Record<z.infer<typeof PostKind>, string> = {
  post: 'Пост',
  comment: 'Комментарий',
  reply: 'Ответ',
  reaction: 'Реакция',
};

export const PostItem = z.object({
  ...itemBase,
  type: z.literal('post'),
  kind: PostKind,
  platform: Platform.default('telegram'),
  /** Где опубликовано: группа, канал, страница. */
  place: z.string().max(256).optional(),
  /** Ссылка на само сообщение. */
  url: HttpUrl.optional(),
  /** Время публикации (для реакции — время реакции), ISO в UTC; null — неизвестно. */
  at: z.string().max(40).nullable(),
  /** Текст поста/комментария; для реакции — текст сообщения, на которое реагировали. */
  text: z.string().max(20_000),
  /** Текст сообщения, на которое отвечали. */
  replyTo: z.string().max(20_000).optional(),
  /** Эмодзи реакции. */
  emoji: z.string().max(64).optional(),
  /** Автор, если это не сама персона (например, ответы персоне). */
  author: z.string().max(256).optional(),
  /** Внешний идентификатор — повторный перенос того же сообщения не дублирует его: tg:<группа>:<сообщение>:<вид>. */
  extId: z.string().max(128).optional(),
});

export const DossierItem = z.discriminatedUnion('type', [AttributeItem, LinkItem, MediaItem, NoteItem, SnapshotItem, PostItem]);

export const Dossier = z.object({
  id: Id,
  /** Сквозной id для экспорта/импорта: у импортированной копии — тот же, что у исходного объекта. */
  uid: Id,
  ownerId: Id,
  kind: DossierKind,
  title: z.string().min(1).max(256),
  summaryMd: z.string().max(100_000),
  tags: z.array(Tag).max(50),
  visibility: DossierVisibility,
  /** Токен публичной ссылки; есть, только пока visibility = public. Виден одному владельцу. */
  publicToken: z.string().nullable(),
  shares: z.array(Share),
  /** Для группы — досье участников. */
  memberIds: z.array(Id),
  coverMediaUrl: z.string().nullable(),
  items: z.array(DossierItem),
  version: z.number().int(),
  updatedAt: z.string(),
});

export const DossierSummary = Dossier.pick({
  id: true, ownerId: true, kind: true, title: true, tags: true, visibility: true, coverMediaUrl: true, updatedAt: true,
}).extend({ itemCount: z.number().int(), role: z.enum(['owner', 'editor', 'viewer']) });

// ---------- Расследования ----------

/** group — группа персон: привязывается к групповому досье (значение enum в БД добавлено миграцией node-type-group). */
export const NodeType = z.enum(['person', 'group', 'organization', 'event', 'location', 'asset', 'document']);

/** Типы узлов, которые привязываются к досье, и вид досье для каждого. */
export const NODE_DOSSIER_KIND: Partial<Record<z.infer<typeof NodeType>, 'person' | 'group'>> = { person: 'person', group: 'group' };

export const NODE_TYPE_LABELS: Record<z.infer<typeof NodeType>, string> = {
  person: 'Персона',
  group: 'Группа персон',
  organization: 'Организация',
  event: 'Событие',
  location: 'Место',
  asset: 'Объект',
  document: 'Документ',
};

/** Наибольшая длина одного свойства узла: картинка 128×128 (data URL) занимает до нескольких десятков килобайт. */
const NODE_PROP_MAX = 100_000;

export const GraphNode = z.object({
  id: Id,
  type: NodeType,
  label: z.string().max(256),
  /** Персона/группа ссылается на досье, а не копирует его. */
  dossierId: Id.nullable(),
  /**
   * Внутренний граф: id узла верхнего уровня, внутри которого лежит этот узел; null — верхний уровень.
   * Уровней два (graph.ts): родитель сам не вложен, связь соединяет узлы одного уровня.
   */
  parentId: Id.nullable().default(null),
  /**
   * Для событий — дата, для мест — координаты и т.п.; note — многострочное пояснение (всплывает при наведении);
   * image — своя картинка узла, data URL 128×128 (у персоны с досье показывается обложка досье).
   */
  props: z.record(z.string().max(64), z.string().max(NODE_PROP_MAX)).refine((p) => Object.keys(p).length <= 32, 'Слишком много свойств узла'),
  position: z.object({ x: z.number(), y: z.number() }),
});

/** Боковая точка соединения блока. */
export const EdgeSide = z.enum(['left', 'right']);

/** Тип связи, когда он не указан: пустой база не принимает, и граф не сохранился бы целиком. */
export const DEFAULT_RELATION = 'связь';

export const GraphEdge = z.object({
  id: Id,
  source: Id,
  target: Id,
  /**
   * Боковая (горизонтальная) связь: из какой боковой точки источника выходит и в какую боковую точку цели входит.
   * Заданы обе — связь боковая; ни одной — обычная, из нижней точки в верхнюю. Одна без другой не бывает (graph.ts).
   */
  sourceSide: EdgeSide.optional(),
  targetSide: EdgeSide.optional(),
  /** Тип связи: родство, работа, владение, участие, контакт… */
  relation: z.string().max(64).transform((s) => (s.trim() ? s : DEFAULT_RELATION)),
  /** Пояснение (многострочное); в графе показываются первые три слова, целиком — при наведении. */
  label: z.string().max(2000).optional(),
  credibility: InfoCredibility.default('6'),
  factIds: z.array(Id).max(5000).default([]),
});

/** Сколько досье показывает страница «Досье» (с обложками); остальные — поиском по названию и тегам. */
export const DOSSIERS_SHOWN = 500;

/** Дата, которую примет база: читается и лежит в пределах 0001–9999 годов. */
const dateText = (v: string | null) => {
  if (v === null) return true;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > -62_135_600_000_000 && t < 253_402_300_800_000;
};

export const Fact = z.object({
  id: Id,
  textMd: z.string().max(20_000),
  occurredAt: z.string().max(40).nullable().refine(dateText, 'Дата события задана неверно'),
  sources: z.array(Source).max(100),
  nodeIds: z.array(Id).max(2000),
  createdAt: z.string().max(40),
});

export const HypothesisStatus = z.enum(['open', 'supported', 'confirmed', 'refuted']);

export const HypothesisStance = z.enum(['supports', 'contradicts']);

/** Довод гипотезы — запись «за» или «против» с текстом в Markdown (как заметка досье). */
export const HypothesisArgument = z.object({
  id: Id,
  stance: HypothesisStance,
  textMd: z.string().min(1).max(20_000),
  createdAt: z.string(),
});

export const Hypothesis = z.object({
  id: Id,
  title: z.string().max(256),
  /** Общее обоснование (осталось от прежнего редактора; новые гипотезы аргументируются доводами). */
  textMd: z.string().max(20_000),
  status: HypothesisStatus,
  /** Факты расследования, отмеченные как подкрепляющие или противоречащие. */
  evidence: z.array(z.object({ factId: Id, stance: HypothesisStance })).max(5000),
  /** Доводы «за» и «против» — два списка в редакторе гипотезы. */
  args: z.array(HypothesisArgument).max(200).default([]),
  createdAt: z.string(),
});

/** Сколько у гипотезы «за» и «против»: доводы вместе с отмеченными фактами. */
export function hypothesisScore(h: { evidence: { stance: string }[]; args?: { stance: string }[] }): { pro: number; con: number } {
  const all = [...h.evidence, ...(h.args ?? [])];
  return { pro: all.filter((x) => x.stance === 'supports').length, con: all.filter((x) => x.stance === 'contradicts').length };
}

export const Investigation = z.object({
  id: Id,
  /** Сквозной id для экспорта/импорта (как у досье). */
  uid: Id,
  ownerId: Id,
  title: z.string().min(1).max(256),
  descriptionMd: z.string().max(100_000),
  tags: z.array(Tag).max(50),
  visibility: InvestigationVisibility,
  /** Токен публичной ссылки (как у досье). */
  publicToken: z.string().nullable(),
  shares: z.array(Share),
  nodes: z.array(GraphNode),
  edges: z.array(GraphEdge),
  facts: z.array(Fact),
  hypotheses: z.array(Hypothesis),
  version: z.number().int(),
  updatedAt: z.string(),
});

export const InvestigationSummary = Investigation.pick({
  id: true, ownerId: true, title: true, tags: true, visibility: true, updatedAt: true,
}).extend({
  nodeCount: z.number().int(),
  factCount: z.number().int(),
  role: z.enum(['owner', 'editor', 'viewer']),
});

// ---------- Поиск ----------

/** choose — по @нику нашлось несколько Telegram ID, пользователь выбирает один (как кнопки в боте). */
export const SearchJobState = z.enum(['running', 'done', 'failed', 'choose']);
export const SearchSectionSchema = z.enum(['attr', 'tg', 'fuzzy', 'geo']);

export const SearchJob = z.object({
  id: Id,
  section: SearchSectionSchema,
  /** attr: вид поиска (phone, email…); tg: режим (comments, likes…); fuzzy: email | plate; geo: radius. */
  kind: z.string(),
  query: z.string(),
  deep: z.boolean(),
  /** Доп. параметры: bday, vehicpart; tg — во что разрешился пользователь (resolvedTgid, via). */
  params: z.record(z.string(), z.string()),
  state: SearchJobState,
  error: z.string().nullable(),
  candidates: z.array(z.string()).nullable(),
  /** Ответ шлюза как есть: leaks / rows / results / comments / users / years. */
  result: z.unknown().nullable(),
  startedAt: z.string(),
  /**
   * У поиска есть сохранённые для редактирования данные (копия result, которую правит пользователь). Тогда
   * search.job отдаёт в result именно их, а не исходный ответ шлюза.
   */
  saved: z.boolean().optional(),
});

// ---------- Типы ----------

export type DossierVisibility = z.infer<typeof DossierVisibility>;
export type InvestigationVisibility = z.infer<typeof InvestigationVisibility>;
export type ShareRole = z.infer<typeof ShareRole>;
export type Share = z.infer<typeof Share>;
export type Tag = z.infer<typeof Tag>;
export type RelationType = z.infer<typeof RelationType>;
export type DossierRelation = z.infer<typeof DossierRelation>;
export type Source = z.infer<typeof Source>;
export type Access = z.infer<typeof Access>;
export type Theme = z.infer<typeof Theme>;
export type Lang = z.infer<typeof Lang>;
export type ListSearchPreset = z.infer<typeof ListSearchPreset>;
export type ListTemplate = z.infer<typeof ListTemplate>;
export type UserSettings = z.infer<typeof UserSettings>;
export type UserSettingsPatch = z.infer<typeof UserSettingsPatch>;
export type User = z.infer<typeof User>;
export type DossierItem = z.infer<typeof DossierItem>;
export type LinkArchive = z.infer<typeof LinkArchive>;
export type LinkArchiveFile = z.infer<typeof LinkArchiveFile>;
export type Dossier = z.infer<typeof Dossier>;
export type DossierSummary = z.infer<typeof DossierSummary>;
export type NodeType = z.infer<typeof NodeType>;
export type GraphNode = z.infer<typeof GraphNode>;
export type GraphEdge = z.infer<typeof GraphEdge>;
export type Fact = z.infer<typeof Fact>;
export type Hypothesis = z.infer<typeof Hypothesis>;
export type HypothesisStatus = z.infer<typeof HypothesisStatus>;
export type Investigation = z.infer<typeof Investigation>;
export type InvestigationSummary = z.infer<typeof InvestigationSummary>;
export type SearchJob = z.infer<typeof SearchJob>;
export type Role = 'owner' | 'editor' | 'viewer';
