// Папка файлов воркера (dsStalkerWorker, [storage] dir): пользователь кладёт туда свои материалы, сайт показывает их
// владельцу воркера для выбора и читает выбранные через туннель WireGuard — у воркера в туннеле на этом порту HTTP-
// сервер (dswg/files.go), только на чтение и только для адреса сайта. Проект — docs/local-storage.md воркера.

/** Возможность воркера из hello: папка файлов открыта сайту. Заданий по ней нет. */
export const WORKER_FILES_CAPABILITY = 'files';
/** Порт файлов на адресе воркера в туннеле (FILES_PORT воркера). */
export const WORKER_FILES_PORT = 8091;
export const WORKER_PATH_MAX = 1024;
/** Подпапка папки воркера, куда сайт сохраняет архивы (dswg/store.go): dsStalker/<досье>/<ссылка>/<архив>.<pdf|wacz>. */
export const WORKER_STORE_DIR = 'dsStalker';

/** Подпапка сайта у воркера: сколько занято, предел (0 — нет) и сколько свободно на диске (null — не узнать). */
export interface WorkerStoreView {
  used: number;
  limit: number;
  free: number | null;
}

const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i;

/** Одно имя пути в папке воркера: те же правила, что у dswg (validName) — не скрытое, допустимое в Windows. */
export function isWorkerName(n: string): boolean {
  if (!n || n.length > 255 || n.startsWith('.') || n.endsWith(' ') || n.endsWith('.')) return false;
  if (/[\u0000-\u001f\u007f<>:"/\\|?*]/.test(n)) return false;
  return !RESERVED.test(n.split('.')[0]!.trimEnd());
}

/** Путь файла или папки от корня папки воркера через «/» ('' — сама папка). */
export function isWorkerPath(p: string, allowRoot = false): boolean {
  if (p === '') return allowRoot;
  return p.length <= WORKER_PATH_MAX && p.split('/').every(isWorkerName);
}

/** Элемент папки воркера. mtime — мс от эпохи. */
export interface WorkerFileEntry {
  name: string;
  dir: boolean;
  size: number;
  mtime: number;
}

export interface WorkerFolderView {
  path: string;
  entries: WorkerFileEntry[];
  /** В папке больше элементов, чем показано. */
  truncated: boolean;
}

/** Воркер пользователя, чья папка файлов может быть открыта сайту. */
export interface WorkerFileSource {
  id: string;
  name: string;
  online: boolean;
}
