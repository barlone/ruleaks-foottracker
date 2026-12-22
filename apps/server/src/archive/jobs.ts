import { createHash, randomBytes } from 'node:crypto';
import type { AppConfig } from '@ft/config';
import {
  ARCHIVE_FORMATS, type ArchiveChannelRef, type ArchiveTarget, type ArchiveChannelView, type ArchiveDriveView, type ArchiveFormat, type ArchiveJobState, type ArchiveJobView,
  type ArchivePartView, isArchiveActive,
} from '@ft/shared';
import { alert, errorLine } from '../alerting.ts';
import { SiteArchiveError, type ArchiveFile, type Deps, type SiteArchiver } from '../ports.ts';
import { saveArchive, saveErrorCode, type SaveTarget } from './save.ts';

// Задания архивации страниц — в памяти сервера, как задания поиска личных страниц: архив нужен тому, кто его
// заказал, пока он не скачал файлы. Задание ведёт сам сервер (опрос службы раз в poll-interval), а не опросы
// браузера: окно ожидания можно скрыть и закрыть досье, захват идёт дальше.
// Перезапуск сервера всё забывает; осиротевший crawl служба удалит сама (DELETE_AFTER, docs/ARCHITECTURE.md форка).
// Готовые файлы живут keep-min, затем crawl удаляется из службы. Одновременно — MAX_RUNNING на процесс
// захватов (у службы один Chrome на 1–2 захвата; сохранение готового архива места не занимает) и PER_USER_RUNNING
// заданий на пользователя.

type Cfg = AppConfig['siteArchive'];

export const MAX_RUNNING = 4;
const PER_USER_RUNNING = 2;
/** Сколько заданий (с завершёнными) помнить на пользователя. */
const PER_USER = 30;
const SWEEP_MS = 60_000;

export class ArchiveRefused extends Error {}

interface Part {
  status: ArchivePartView['status'];
  error: string | null;
  file: ArchiveFile | null;
  /** Размер остаётся и после того, как файл в службе удалён (архив ушёл на Диск). */
  size: number | null;
  sha256: string | null;
}

interface Job {
  id: string;
  userId: string;
  dossierId: string;
  itemId: string;
  url: string;
  formats: ArchiveFormat[];
  /** «Открыть с сервера» (ArchiveJobView.preview): только просмотр, на Диск не уходит. */
  preview: boolean;
  /** Канал выхода службы (ArchiveJobView.channel). */
  channel: ArchiveChannelRef | null;
  state: ArchiveJobState;
  startedAt: string;
  finishedAt: string | null;
  expiresAt: number | null;
  parts: Map<ArchiveFormat, Part>;
  error: string | null;
  ref: string | null;
  ctrl: AbortController;
  /** Что выбрал пользователь; null — не выбирал (прежнее поведение: на Диск, если он подключён). */
  target: ArchiveTarget | null;
  /** Куда архив сохранён или сохраняется (ArchiveJobView.target). */
  savedTo: SaveTarget | null;
  /** target = worker: в папку какого своего воркера. */
  workerId: string | null;
  drive: ArchiveDriveView;
}

const jobs = new Map<string, Job>();

let archiver: SiteArchiver | null = null;
let deps: Deps;
let cfg: Cfg;

/** Подключение службы (deps.siteArchive), Диска (deps.drive) и настроек; вызывается при старте сервера. */
export function initArchiveJobs(d: Deps, c: Cfg) {
  archiver = d.siteArchive;
  deps = d;
  cfg = c;
}

setInterval(() => void sweep(), SWEEP_MS).unref();

async function sweep() {
  const now = Date.now();
  for (const j of jobs.values()) {
    // Идёт сохранение на Диск (в том числе ручное, начатое перед самым концом срока) — файлы ещё нужны.
    if (j.expiresAt !== null && now > j.expiresAt && j.drive.status !== 'uploading') {
      jobs.delete(j.id);
      void dropCapture(j);
    }
  }
}

/** Ручное сохранение готового задания: файлы службы ещё читаются, убирать задание нельзя. */
const isSaving = (j: Job) => !isArchiveActive(j.state) && j.drive.status === 'uploading';

/** Удалить захват из службы (файлы, логи, строку с адресом цели). Ошибка — только в журнал службы и алерт. */
async function dropCapture(j: Job) {
  const ref = j.ref;
  if (!ref || !archiver) return;
  j.ref = null;
  try {
    await archiver.remove(ref);
  } catch (e) {
    console.warn(`site-archive: не удалось удалить crawl ${ref}: ${errorLine(e)}`);
  }
}

// Каналы выхода службы: список с признаком «узел отвечает» живёт CHANNELS_TTL_MS — окно выбора открывают часто, а
// служба на каждый запрос проверяет соединение со всеми узлами.
const CHANNELS_TTL_MS = 15_000;
let channelsCache: { at: number; list: ArchiveChannelView[] } | null = null;

/** Каналы выхода службы; [] — каналов нет. Ошибка службы — исключение (SiteArchiveError). */
export async function archiveChannels(): Promise<ArchiveChannelView[]> {
  if (!archiver) return [];
  if (channelsCache && Date.now() - channelsCache.at < CHANNELS_TTL_MS) return channelsCache.list;
  const list = await archiver.channels(AbortSignal.timeout(cfg.timeoutMs));
  channelsCache = { at: Date.now(), list };
  return list;
}

/**
 * Канал захвата по имени из запроса; без имени — канал службы по умолчанию. Неизвестное имя — ARCHIVE_CHANNEL.
 * Список не получен (служба недоступна) — имя уходит как есть: служба сама его проверит или захват не начнётся.
 */
export async function resolveChannel(name: string | undefined): Promise<ArchiveChannelRef | null> {
  let list: ArchiveChannelView[];
  try {
    list = await archiveChannels();
  } catch {
    return name ? { name, label: name } : null;
  }
  if (!list.length) {
    if (name) throw new ArchiveRefused('ARCHIVE_CHANNEL');
    return null;
  }
  const c = name ? list.find((x) => x.name === name) : list.find((x) => x.default);
  if (!c) throw new ArchiveRefused('ARCHIVE_CHANNEL');
  return { name: c.name, label: c.label };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      done();
    }, { once: true });
  });

function finish(j: Job, state: 'done' | 'failed' | 'cancelled', error: string | null = null) {
  if (!isArchiveActive(j.state)) return;
  j.state = state;
  j.error = error;
  j.finishedAt = new Date().toISOString();
  // Файлы ждут скачивания keep-min; без файлов задание просто остаётся в списке на то же время.
  j.expiresAt = Date.now() + cfg.keepMs;
  for (const p of j.parts.values()) if (p.status === 'pending' || p.status === 'running') p.status = state === 'cancelled' ? 'skipped' : 'failed';
}

async function sha256(file: ArchiveFile): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of file.open()) h.update(chunk as Buffer);
  return h.digest('hex');
}

const errorCode = (e: unknown) =>
  e instanceof SiteArchiveError ? (e.code === 'TIMEOUT' || e.code === 'NET' ? 'ARCHIVE_UNAVAILABLE' : e.code === 'AUTH' ? 'ARCHIVE_UNAVAILABLE' : 'ARCHIVE_FAILED') : 'ARCHIVE_FAILED';

async function run(j: Job) {
  const a = archiver!;
  const { signal } = j.ctrl;
  const deadline = Date.now() + cfg.jobTimeoutMs;
  try {
    j.ref = await a.start(j.url, j.formats, signal, j.channel?.name ?? null);
    if (signal.aborted) return void dropCapture(j);
    let fails = 0;
    for (;;) {
      await sleep(cfg.pollIntervalMs, signal);
      if (signal.aborted) return void dropCapture(j);
      if (Date.now() > deadline) {
        finish(j, 'failed', 'ARCHIVE_TIMEOUT');
        return void dropCapture(j);
      }
      let p;
      try {
        p = await a.poll(j.ref, signal);
        fails = 0;
      } catch (e) {
        // Короткий сбой связи — не повод бросать захват; несколько подряд — служба лежит.
        if (signal.aborted) return void dropCapture(j);
        if (++fails < 5) continue;
        throw e;
      }
      // Отменено, пока служба отвечала: итог уже записан, состояние не трогаем — иначе задание навсегда заняло бы место.
      if (signal.aborted) return void dropCapture(j);
      j.state = p.stage === 'queued' ? 'queued' : 'capturing';
      for (const f of j.formats) {
        const got = p.parts[f];
        if (got) Object.assign(j.parts.get(f)!, { status: got.status, error: got.error, file: got.file, size: got.file?.size ?? null });
      }
      if (p.stage !== 'done') continue;
      j.state = 'finishing';
      for (const part of j.parts.values()) {
        if (part.status === 'ok' && part.file) part.sha256 = await sha256(part.file);
        else if (part.status === 'ok') part.status = 'failed';
      }
      if (signal.aborted) return void dropCapture(j);
      const anyOk = [...j.parts.values()].some((x) => x.status === 'ok');
      if (!anyOk) {
        finish(j, 'failed', 'ARCHIVE_NO_FILES');
        // Ни одного файла — хранить в службе нечего.
        return void dropCapture(j);
      }
      // Архив сразу уходит туда, куда выбрал пользователь, и записывается в досье; «только скачать» (или Диск не
      // подключён) — файлы ждут скачивания или ручного сохранения из окна итога.
      const to = j.preview ? null : await autoTarget(j);
      if (signal.aborted) return void dropCapture(j);
      if (to) {
        j.state = 'uploading';
        await upload(j, to);
        if (signal.aborted) return;
      }
      finish(j, 'done');
      return;
    }
  } catch (e) {
    if (signal.aborted) return void dropCapture(j);
    const msg = errorLine(e);
    console.warn(`site-archive: задание ${j.id}: ${msg}`);
    // В алерт — только код: текст ошибки бывает телом ответа службы с адресом архивируемой страницы.
    if (e instanceof SiteArchiveError && e.code !== 'PARSE') alert(`site-archive:${e.code}`, `Служба архивации страниц: отказ ${e.code} (подробности — в журнале сервера)`);
    finish(j, 'failed', errorCode(e));
    void dropCapture(j);
  }
}

/** Куда сохранить без вопросов: выбор пользователя; Диск (и «не выбирал») — только если он подключён. */
async function autoTarget(j: Job): Promise<SaveTarget | null> {
  if (j.target === 'download') return null;
  if (j.target === 'server') return 'server';
  if (j.target === 'worker') return 'worker';
  return deps.drive && (await deps.drive.status(j.userId)) ? 'drive' : null;
}

/** Сохранение готовых файлов (Диск или хранилище сервера) и запись в досье; итог — в j.drive. После записи файлы в службе не нужны. */
const saving = new Set<Promise<void>>();
let closing = false;

export async function drainArchives() {
  closing = true;
  await Promise.allSettled([...saving]);
}

function upload(j: Job, to: SaveTarget) {
  if (closing) return Promise.resolve();
  const work = save(j, to).finally(() => saving.delete(work));
  saving.add(work);
  return work;
}

async function save(j: Job, to: SaveTarget) {
  j.savedTo = to;
  const files = [...j.parts.entries()].filter(([, p]) => p.status === 'ok' && p.file && p.sha256).map(([format, p]) => ({ format, file: p.file!, sha256: p.sha256! }));
  j.drive = { status: 'uploading', error: null, archiveId: null };
  try {
    const archiveId = await saveArchive(deps, to, {
      userId: j.userId, dossierId: j.dossierId, itemId: j.itemId, url: j.url, at: j.finishedAt ?? new Date().toISOString(), channel: j.channel, files,
      workerId: j.workerId,
    }, j.ctrl.signal);
    j.drive = { status: 'saved', error: null, archiveId };
    await dropCapture(j);
    for (const p of j.parts.values()) p.file = null;
  } catch (e) {
    if (j.ctrl.signal.aborted) {
      // Не «сохраняется»: такое задание страница опрашивала бы, а уборка обходила бы бесконечно.
      j.drive = { status: 'none', error: null, archiveId: null };
      return;
    }
    const code = saveErrorCode(e, to);
    console.warn(`site-archive: задание ${j.id}: сохранение (${to}) — ${code}: ${errorLine(e)}`);
    if (code === 'DRIVE_FAILED') alert('drive:upload', `Google Диск: не удалось сохранить архив: ${errorLine(e)}`);
    if (code === 'STORE_FAILED') alert('archive-store:save', `Хранилище архивов: не удалось сохранить архив: ${errorLine(e)}`);
    if (code === 'WORKER_FILES_FAILED') alert('worker-files:save', `Папка воркера: не удалось сохранить архив: ${errorLine(e)}`);
    j.drive = { status: 'failed', error: code, archiveId: null };
  }
}

/**
 * Сохранить готовое задание из окна итога: на Диск, в хранилище сервера или в папку воркера workerId (сразу не
 * сохранялось или не удалось).
 */
export function saveArchiveJob(userId: string, id: string, to: SaveTarget, workerId: string | null = null): ArchiveJobView {
  const j = jobs.get(id);
  if (!j || j.userId !== userId) throw new ArchiveRefused('NOT_FOUND');
  // Просмотр мог заказать и читатель досье, а запись архива в досье — право редактора: сохраняется обычный захват.
  if (j.preview) throw new ArchiveRefused('ARCHIVE_PREVIEW');
  if (j.state !== 'done' || j.drive.status === 'saved' || j.drive.status === 'uploading') return view(j);
  if (!j.ref || ![...j.parts.values()].some((p) => p.status === 'ok' && p.file)) throw new ArchiveRefused('ARCHIVE_EXPIRED');
  // Сервер останавливается: сохранение уже не начнётся.
  if (closing) throw new ArchiveRefused('ARCHIVE_UNAVAILABLE');
  j.drive = { status: 'uploading', error: null, archiveId: null };
  if (to === 'worker') j.workerId = workerId;
  void upload(j, to);
  return view(j);
}

const mine = (userId: string) => [...jobs.values()].filter((j) => j.userId === userId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));

/**
 * Ставит захват ссылки; уже идущий захват той же ссылки тем же пользователем (того же вида — архив или просмотр)
 * возвращается как есть. preview — «Открыть с сервера»: только WACZ, без Диска. channel — из resolveChannel.
 */
export function startArchive(userId: string, t: {
  dossierId: string; itemId: string; url: string; formats: ArchiveFormat[]; preview?: boolean; channel?: ArchiveChannelRef | null;
  target?: ArchiveTarget; workerId?: string | null;
}): ArchiveJobView {
  if (!archiver) throw new ArchiveRefused('ARCHIVE_DISABLED');
  const preview = t.preview === true;
  const same = mine(userId).find((j) => j.itemId === t.itemId && j.url === t.url && j.preview === preview && isArchiveActive(j.state));
  if (same) return view(same);
  if (mine(userId).filter((j) => isArchiveActive(j.state)).length >= PER_USER_RUNNING) throw new ArchiveRefused('ARCHIVE_USER_BUSY');
  // Готовый архив, который ещё сохраняется (медленный канал воркера), Chrome службы не держит.
  if ([...jobs.values()].filter((j) => isArchiveActive(j.state) && j.state !== 'uploading').length >= MAX_RUNNING) throw new ArchiveRefused('ARCHIVE_BUSY');
  for (const j of mine(userId).filter((x) => !isArchiveActive(x.state) && !isSaving(x)).slice(PER_USER - 1)) {
    jobs.delete(j.id);
    void dropCapture(j);
  }
  const formats = preview ? (['wacz'] as ArchiveFormat[]) : ARCHIVE_FORMATS.filter((f) => t.formats.includes(f));
  const job: Job = {
    id: randomBytes(12).toString('base64url'),
    userId,
    dossierId: t.dossierId,
    itemId: t.itemId,
    url: t.url,
    formats,
    preview,
    channel: t.channel ?? null,
    state: 'queued',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    expiresAt: null,
    parts: new Map(formats.map((f) => [f, { status: 'pending', error: null, file: null, size: null, sha256: null }])),
    error: null,
    ref: null,
    ctrl: new AbortController(),
    target: t.target ?? null,
    savedTo: null,
    workerId: t.workerId ?? null,
    drive: { status: 'none', error: null, archiveId: null },
  };
  jobs.set(job.id, job);
  void run(job);
  return view(job);
}

export function archiveJob(userId: string, id: string): ArchiveJobView | null {
  const j = jobs.get(id);
  return j && j.userId === userId ? view(j) : null;
}

/** Задания пользователя по досье — для строк раздела «Ссылки». */
export function dossierArchives(userId: string, dossierId: string): ArchiveJobView[] {
  return mine(userId).filter((j) => j.dossierId === dossierId).map(view);
}

export function cancelArchive(userId: string, id: string): boolean {
  const j = jobs.get(id);
  if (!j || j.userId !== userId || !isArchiveActive(j.state)) return false;
  j.ctrl.abort();
  finish(j, 'cancelled');
  void dropCapture(j);
  return true;
}

/** Убрать задание из списка (и файлы из службы) раньше срока; false — его нет или его архив сейчас сохраняется. */
export function dismissArchive(userId: string, id: string): boolean {
  const j = jobs.get(id);
  if (!j || j.userId !== userId || isSaving(j)) return false;
  if (isArchiveActive(j.state)) cancelArchive(userId, id);
  jobs.delete(id);
  void dropCapture(j);
  return true;
}

/** Файл готового задания для скачивания (маршрут /site-archive/…); null — нет или срок вышел. */
export function archiveFile(userId: string, id: string, format: ArchiveFormat): { job: ArchiveJobView; file: ArchiveFile } | null {
  const j = jobs.get(id);
  if (!j || j.userId !== userId || j.state !== 'done' || (j.expiresAt !== null && Date.now() > j.expiresAt)) return null;
  const p = j.parts.get(format);
  return p?.status === 'ok' && p.file ? { job: view(j), file: p.file } : null;
}

function view(j: Job): ArchiveJobView {
  return {
    id: j.id,
    dossierId: j.dossierId,
    itemId: j.itemId,
    url: j.url,
    formats: j.formats,
    preview: j.preview,
    channel: j.channel ? { ...j.channel } : null,
    state: j.state,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    expiresAt: j.expiresAt === null ? null : new Date(j.expiresAt).toISOString(),
    parts: j.formats.map((f) => {
      const p = j.parts.get(f)!;
      return { format: f, status: p.status, error: p.error, size: p.size, sha256: p.sha256 };
    }),
    error: j.error,
    drive: { ...j.drive },
    target: j.drive.status === 'none' ? null : j.savedTo,
  };
}
