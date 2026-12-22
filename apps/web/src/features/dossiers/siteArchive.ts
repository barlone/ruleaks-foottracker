import { useEffect, useRef, useState } from 'react';
import { WACZ_UPLOAD_PATH, isArchiveActive, type ArchiveChannelView, type ArchiveFormat, type ArchiveJobView, type ArchiveStoreView, type ArchiveTarget, type DriveStatusView, type LinkArchive, type LinkArchiveFile, type WaczAttachView, type WorkerFileSource, type WaczPdfLayout, type WaczPdfView, type WaczVerifyView } from '@ft/shared';
import { t } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';

// Архивы страниц ссылок досье (служба RuLeaks.ArchiveBox, routers/siteArchive.ts): настройки, задания, Google Диск.
// Компоненты — SiteArchive.tsx.

/** null — службы нет: кнопок архивации не показывать. */
export function useArchiveConfig() {
  return trpc.siteArchive.config.useQuery(undefined, { staleTime: Infinity }).data ?? null;
}

/** Google Диск пользователя: перечитывается при возврате на вкладку (подключали в соседней). */
export function useDriveStatus(enabled: boolean) {
  return trpc.siteArchive.drive.useQuery(undefined, { enabled, refetchOnWindowFocus: true, staleTime: 30_000 }).data ?? null;
}

/**
 * Каналы выхода службы (через какой выходной узел служба откроет страницу); [] — каналов нет. Перечитываются при
 * возврате на вкладку и не чаще раза в 15 с: «узел не отвечает» меняется.
 */
export function useArchiveChannels(enabled: boolean): ArchiveChannelView[] {
  return trpc.siteArchive.channels.useQuery(undefined, { enabled, staleTime: 15_000, refetchOnWindowFocus: true }).data ?? [];
}

/**
 * Хранилище архивов на сервере для пользователя (можно ли сохранять, сколько занято); null — службы нет. Перечитывается
 * при возврате на вкладку: квоту мог выдать администратор.
 */
export function useArchiveStorage(enabled: boolean): ArchiveStoreView | null {
  return trpc.userStorage.status.useQuery(undefined, { enabled, staleTime: 15_000, refetchOnWindowFocus: true }).data ?? null;
}

export const formatShort = (f: ArchiveFormat) => (f === 'pdf' ? 'PDF' : 'WACZ');

/** Что станет с файлом архива, когда запись уберут из досье (siteArchive.removeSaved): зависит от места самого файла. */
type FileFate = 'server' | 'worker' | 'trash' | 'keepWorker' | 'keepLink' | 'keepDrive';

function fateOf(f: LinkArchiveFile, mine: boolean): FileFate {
  if (f.storeId) return 'server';
  if (f.publicDriveId) return 'keepLink';
  if (f.workerId) return f.workerSaved ? 'worker' : 'keepWorker';
  return mine ? 'trash' : 'keepDrive';
}

/** Подсказка кнопки «убрать архив»: файлы одной записи могут лежать в разных местах (PDF из WACZ — в квоте на сервере). */
export function removeArchiveTitle(a: LinkArchive, meId: string | null): string {
  const by = new Map<FileFate, string[]>();
  for (const f of a.files) {
    const fate = fateOf(f, a.by === meId);
    by.set(fate, [...(by.get(fate) ?? []), formatShort(f.format)]);
  }
  if (by.size <= 1) {
    switch ([...by.keys()][0]) {
      case 'server': return t('Удалить архив (файлы удаляются с сервера)');
      case 'worker': return t('Удалить архив (файлы удаляются из папки воркера)');
      case 'keepLink': return t('Убрать архив из досье (файл останется на Google Диске по ссылке)');
      case 'keepWorker': return t('Убрать архив из досье (файл останется в папке воркера)');
      case 'keepDrive': return t('Убрать архив из досье (файлы останутся на Диске владельца)');
      default: return t('Удалить архив (файлы — в корзину вашего Google Диска)');
    }
  }
  const files = [...by].map(([fate, formats]) => {
    const name = formats.join(' + ');
    switch (fate) {
      case 'server': return t('{name} удалится с сервера', { name });
      case 'worker': return t('{name} удалится из папки воркера', { name });
      case 'trash': return t('{name} — в корзину вашего Google Диска', { name });
      case 'keepLink': return t('{name} останется на Google Диске по ссылке', { name });
      case 'keepWorker': return t('{name} останется в папке воркера', { name });
      case 'keepDrive': return t('{name} останется на Диске владельца', { name });
    }
  });
  return t('Убрать архив из досье: {files}', { files: files.join('; ') });
}

const TARGET_KEY = 'ft.archiveTarget';

const WORKER_KEY = 'ft.archiveWorker';

/** Куда сохранить архив (useTargetChoice): место, состояние хранилища сервера, свои воркеры с папкой файлов. */
export interface TargetChoice {
  value: ArchiveTarget;
  onChange: (t: ArchiveTarget) => void;
  store: ArchiveStoreView | null;
  /** Свои воркеры с папкой файлов; [] — нет (вариант «На компьютере с воркером» выключен). */
  workers: WorkerFileSource[];
  /** value = worker: какой воркер (на связи); иначе — тот, что будет выбран. */
  workerId: string | null;
  onWorker: (id: string) => void;
}

/** Свои воркеры с папкой файлов (routers/workers.ts fileSources): «на связи» меняется — перечитываются раз в 30 с. */
export function useFileWorkers(enabled: boolean): WorkerFileSource[] {
  return trpc.workers.fileSources.useQuery(undefined, { enabled, refetchInterval: 30_000, refetchOnWindowFocus: true }).data ?? [];
}

/** Можно ли сейчас выбрать это место хранения. */
export function targetAllowed(target: ArchiveTarget, drive: DriveStatusView | null, store: ArchiveStoreView | null, workers: WorkerFileSource[] = []): boolean {
  if (target === 'server') return store?.state === 'ok' && store.used < store.quota;
  if (target === 'drive') return !!drive?.connected;
  if (target === 'worker') return workers.some((w) => w.online);
  return true;
}

function useStored(key: string): [string | null, (v: string) => void] {
  const [stored, setStored] = useState<string | null>(() => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  });
  const set = (v: string) => {
    setStored(v);
    try {
      localStorage.setItem(key, v);
    } catch {
      // без localStorage выбор живёт до перезагрузки страницы
    }
  };
  return [stored, set];
}

/**
 * Куда сохранить архив: последний выбор в этом браузере, если он ещё доступен, иначе Google Диск (когда подключён),
 * иначе «только скачать». Воркер — последний выбранный, если он на связи, иначе первый на связи.
 */
export function useTargetChoice(drive: DriveStatusView | null, store: ArchiveStoreView | null, enabled: boolean): TargetChoice {
  const [stored, setStored] = useStored(TARGET_KEY);
  const [storedWorker, setStoredWorker] = useStored(WORKER_KEY);
  const workers = useFileWorkers(enabled);
  const online = workers.filter((w) => w.online);
  const worker = online.find((w) => w.id === storedWorker) ?? online[0] ?? null;
  const wanted = stored === 'server' || stored === 'drive' || stored === 'download' || stored === 'worker' ? stored : null;
  const value: ArchiveTarget = wanted && targetAllowed(wanted, drive, store, workers) ? wanted : drive?.connected ? 'drive' : 'download';
  return { value, onChange: setStored, store, workers, workerId: worker?.id ?? null, onWorker: setStoredWorker };
}

const CHANNEL_KEY = 'ft.archiveChannel';

/** Выбранный канал: последний выбор в этом браузере, если он ещё есть, иначе канал службы по умолчанию. */
export function useChannelChoice(channels: ArchiveChannelView[]): [string | undefined, (name: string) => void] {
  const [stored, setStored] = useState<string | null>(() => {
    try {
      return localStorage.getItem(CHANNEL_KEY);
    } catch {
      return null;
    }
  });
  const value = channels.find((c) => c.name === stored)?.name ?? channels.find((c) => c.default)?.name ?? channels[0]?.name;
  const choose = (name: string) => {
    setStored(name);
    try {
      localStorage.setItem(CHANNEL_KEY, name);
    } catch {
      // без localStorage выбор живёт до перезагрузки страницы
    }
  };
  return [value, choose];
}

const busy = (j: ArchiveJobView) => isArchiveActive(j.state) || j.drive.status === 'uploading';

/** Задания пользователя по досье; пока хоть одно идёт (или сохраняется на Диск) — опрос каждые 2 с. */
export function useDossierArchives(dossierId: string, enabled: boolean) {
  return trpc.siteArchive.list.useQuery({ dossierId }, {
    enabled,
    refetchInterval: (q) => (q.state.data?.some(busy) ? 2000 : false),
    refetchIntervalInBackground: true,
  }).data ?? [];
}

/**
 * Задание для строки ссылки (список отсортирован сервером: новые первыми): идущее, иначе последнее готовое —
 * отменённый или неудавшийся повторный захват не прячет уже снятый архив, — иначе последнее любое. Готовое задание по
 * прежнему адресу ссылки не показывается: это архив другой страницы.
 */
export function latestFor(jobs: ArchiveJobView[], itemId: string, url: string): ArchiveJobView | null {
  // «Открыть с сервера» — не архив: свой ход и плеер в WebLinks.tsx, у ссылки не показывается.
  const mine = jobs.filter((j) => j.itemId === itemId && !j.preview && (j.url === url || busy(j)));
  return mine.find(busy) ?? mine.find((j) => j.state === 'done') ?? mine[0] ?? null;
}

export const archiveFileUrl = (jobId: string, format: ArchiveFormat, inline = false) =>
  `/site-archive/${encodeURIComponent(jobId)}/${format}${inline ? '?inline=1' : ''}`;

/** Сохранённый архив (LinkArchive): сервер отдаёт его с Диска того, кто снял, или из своего хранилища. */
export const savedFileUrl = (dossierId: string, itemId: string, archiveId: string, format: ArchiveFormat, inline = false) =>
  `/site-archive/saved/${[dossierId, itemId, archiveId].map(encodeURIComponent).join('/')}/${format}${inline ? '?inline=1' : ''}`;

/** Подключить Google Диск: уход на Google и возврат на эту же страницу. */
export const driveConnectUrl = () => `/site-archive/google/connect?back=${encodeURIComponent(location.pathname + location.search)}`;

/** Доля выполненного для шкалы: null — служба ещё не взяла страницу (длительность неизвестна). */
export function archiveProgress(j: ArchiveJobView): number | null {
  if (j.state === 'queued') return null;
  if (!isArchiveActive(j.state)) return 1;
  const n = j.parts.length;
  if (j.state === 'uploading') return (n + 1) / (n + 2);
  const finished = j.parts.filter((p) => p.status !== 'pending' && p.status !== 'running').length;
  const running = j.parts.filter((p) => p.status === 'running').length;
  // Последние доли — проверка файлов и сохранение на Диск.
  return j.state === 'finishing' ? n / (n + 2) : (finished + running * 0.4) / (n + 2);
}

/**
 * Загрузить готовый WACZ с компьютера к ссылке досье (POST /user-files/wacz/…, в счёт квоты). XMLHttpRequest, а не
 * fetch — ради шкалы отправки. Ответ — id записи об архиве; отказ — Error с кодом в message (WACZ_*, STORE_*…), обрыв
 * соединения — код NET, отмена — AbortError.
 */
export function uploadWacz(dossierId: string, itemId: string, file: File, onProgress: (sent: number) => void, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${WACZ_UPLOAD_PATH}/${encodeURIComponent(dossierId)}/${encodeURIComponent(itemId)}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      const body = xhr.response as { archiveId?: unknown; error?: unknown } | null;
      if (xhr.status === 200 && typeof body?.archiveId === 'string') return resolve(body.archiveId);
      // Наш отказ — код заглавными буквами; иное поле error (ответ прокси, необработанная ошибка сервера) кодом не считается.
      const code = typeof body?.error === 'string' && /^[A-Z][A-Z0-9_]*$/.test(body.error) ? body.error : null;
      // 413 без нашего ответа — отказ прокси перед сервером (у Cloudflare предел тела запроса — 100 МБ).
      // 5xx без нашего ответа — запрос не дошёл до приложения (прокси nginx / Cloudflare).
      reject(new Error(code ?? (xhr.status === 413 ? 'WACZ_PROXY_SIZE' : xhr.status >= 500 ? 'UPLOAD_PROXY' : `HTTP_${xhr.status}`)));
    };
    xhr.onerror = () => reject(new Error('NET'));
    xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/**
 * Фоновые задания архивов (подключение по ссылке Диска, проверка sha256, PDF из WACZ) живут в памяти сервера: после
 * его перезапуска сервер задания не помнит и на опрос отвечает null. Такое задание считается сорвавшимся с этим
 * кодом — иначе окно ждало бы его вечно.
 */
export const JOB_LOST = 'ARCHIVE_JOB_LOST';

/**
 * Последнее состояние задания id, пришедшее с сервера (до первого ответа — first, ответ на запуск). Сервер помнит
 * законченное задание минуты: null на опрос после этого — не срыв, итог уже известен.
 */
function useLastView<T extends { id: string }>(id: string | null, job: T | null | undefined, first: T | null): T | null {
  const last = useRef<T | null>(null);
  if (job && job.id === id) last.current = job;
  return last.current && last.current.id === id ? last.current : first;
}

/** Подключение готового WACZ по ссылке Google Диска: состояние фонового скачивания на сервере. */
export function useWaczAttachJob(id: string | null): WaczAttachView | null {
  const data = trpc.siteArchive.attachJob.useQuery({ id: id ?? '' }, {
    enabled: !!id,
    refetchInterval: (q) => (q.state.data?.state === 'running' || q.state.data === undefined ? 1000 : false),
    // И в фоновой вкладке: сервер помнит законченное задание 10 минут, а без опроса вкладка, вернувшись позже,
    // получила бы «задания нет» и сочла бы законченное потерянным.
    refetchIntervalInBackground: true,
  }).data;
  if (!id || data === undefined) return null;
  return data ?? { id, state: 'failed', bytes: 0, total: null, error: JOB_LOST, archiveId: null };
}

/**
 * Проверка sha256 файлов WACZ в окне «Сведения»: start запускает (или сразу отдаёт готовый ответ), состояние
 * опрашивается раз в секунду, пока идёт; cancel — отмена (и при закрытии окна).
 */
export function useWaczVerify(target: { dossierId: string; itemId: string; archiveId: string } | null) {
  const [id, setId] = useState<string | null>(null);
  const [first, setFirst] = useState<WaczVerifyView | null>(null);
  const utils = trpc.useUtils();
  // Поколение запуска: ответ, пришедший после reset (окно закрыли, пока проверка заводилась), не показывается — окно
  // к тому времени может быть открыто для другого архива, — а заведённая проверка отменяется.
  const gen = useRef(0);
  const start = trpc.siteArchive.waczVerify.useMutation();
  const job = trpc.siteArchive.waczVerifyJob.useQuery({ id: id ?? '' }, {
    enabled: !!id && first?.state === 'running',
    refetchInterval: (q) => (q.state.data?.state === 'running' || q.state.data === undefined ? 1000 : false),
    // И в фоновой вкладке: сервер помнит законченное задание 10 минут, а без опроса вкладка, вернувшись позже,
    // получила бы «задания нет» и сочла бы законченное потерянным.
    refetchIntervalInBackground: true,
  }).data;
  const known = useLastView(id, job, first);
  const view: WaczVerifyView | null = !id ? null
    : job && job.id === id ? job
    : job === null && known?.state === 'running' ? { ...known, state: 'failed', error: JOB_LOST }
    : known;
  const cancel = (jobId: string) => void utils.client.siteArchive.waczVerifyCancel.mutate({ id: jobId }).catch(() => undefined);
  // Страницу закрыли при идущей проверке: без отмены она дочитала бы архив впустую и занимала место в очереди.
  const live = useRef<string | null>(null);
  live.current = id && view?.state === 'running' ? id : null;
  useEffect(() => () => {
    gen.current++;
    if (live.current) cancel(live.current);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    view,
    error: start.error,
    starting: start.isPending,
    start: () => {
      if (!target) return;
      const g = gen.current;
      start.mutateAsync(target).then((v) => {
        if (g !== gen.current) {
          if (v.state === 'running') cancel(v.id);
          return;
        }
        setFirst(v);
        setId(v.id);
      }, () => undefined);
    },
    cancel: () => { if (id && view?.state === 'running') cancel(id); },
    reset: () => { gen.current++; setId(null); setFirst(null); start.reset(); },
  };
}

/** Печать ещё идёт (в очереди, печатается или сохраняется). */
export const waczPdfActive = (v: WaczPdfView | null | undefined) => !!v && v.state !== 'done' && v.state !== 'failed';

/**
 * PDF из WACZ сохранённого архива: start ставит печать (archive/waczPdf.ts), состояние опрашивается раз в секунду,
 * пока идёт; cancel — отмена.
 */
export function useWaczPdf(target: { dossierId: string; itemId: string; archiveId: string } | null) {
  const [id, setId] = useState<string | null>(null);
  const [first, setFirst] = useState<WaczPdfView | null>(null);
  // Поколение запуска — как в useWaczVerify: ответ после reset (окно закрыли, пока печать заводилась) не показывается,
  // заведённая печать отменяется.
  const gen = useRef(0);
  const start = trpc.siteArchive.waczPdf.useMutation();
  const cancelM = trpc.siteArchive.waczPdfCancel.useMutation();
  const job = trpc.siteArchive.waczPdfJob.useQuery({ id: id ?? '' }, {
    enabled: !!id,
    refetchInterval: (q) => (waczPdfActive(q.state.data) || q.state.data === undefined ? 1000 : false),
    // И в фоновой вкладке: сервер помнит законченное задание 10 минут, а без опроса вкладка, вернувшись позже,
    // получила бы «задания нет» и сочла бы законченное потерянным.
    refetchIntervalInBackground: true,
  }).data;
  const known = useLastView(id, job, first);
  const view: WaczPdfView | null = !id ? null
    : job && job.id === id ? job
    : job === null && known && waczPdfActive(known) ? { ...known, state: 'failed', error: JOB_LOST }
    : known;
  return {
    view,
    error: start.error,
    starting: start.isPending,
    /** to — запись, если её ещё нет в target (только что подключённый WACZ). */
    start: (layout: WaczPdfLayout, to?: { dossierId: string; itemId: string; archiveId: string }) => {
      const where = to ?? target;
      if (!where) return;
      const g = gen.current;
      start.mutateAsync({ ...where, layout }).then((v) => {
        if (g !== gen.current) return cancelM.mutate({ id: v.id });
        setFirst(v);
        setId(v.id);
      }, () => undefined);
    },
    cancel: () => { if (id && waczPdfActive(view)) cancelM.mutate({ id }); },
    reset: () => { gen.current++; setId(null); setFirst(null); start.reset(); },
  };
}
