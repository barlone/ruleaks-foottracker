// Установщики dsStalkerWorker, которые сайт отдаёт из окна «Воркеры» ([workers] downloads-dir на сервере).
// Имя файла в папке — только отсюда: из запроса приходит id варианта, а не путь.

export interface WorkerBuild {
  id: string;
  /** Название варианта в выборе (русское; переводится там, где показано). */
  label: string;
  /** Имя файла в папке загрузок и имя, под которым его сохранит браузер. */
  file: string;
}

/**
 * Новый вариант (Linux, Windows без окна, другая архитектура) — новая строка здесь и файл в папке на сервере.
 * В папке лежит установщик, а не рабочий файл воркера (dsStalkerWorker.exe): тот ставит уже установщик.
 */
export const WORKER_BUILDS: readonly WorkerBuild[] = [
  { id: 'win-x64-gui', label: 'Windows x64 — программа с окном', file: 'dsStalkerWorker_Install_win_x64.exe' },
];

/** Вариант, файл которого есть на сервере. */
export interface WorkerBuildView extends WorkerBuild {
  size: number;
  /** Когда файл на сервере изменён (ISO) — по нему видно, свежая ли сборка. */
  updatedAt: string;
  sha256: string;
}

/** Под /trpc/ намеренно: этот путь уже передают все прокси (при воркерах через WireGuard location /worker/ нет). */
export const WORKER_DOWNLOAD_PATH = '/trpc/workers.file';
export const workerDownloadUrl = (id: string) => `${WORKER_DOWNLOAD_PATH}/${encodeURIComponent(id)}`;
