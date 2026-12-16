import { Worker } from 'node:worker_threads';
import { ImportError, type ExportPackage, type ImportErrorCode } from './read.ts';

// Разбор файла импорта в отдельном потоке (parse-worker.ts). Файл — чужие данные: распаковка, JSON.parse и проверка
// схем в главном потоке останавливали бы запросы всех пользователей, а нехватка памяти — весь сервер. Поток — на один
// файл: после ответа завершается и отдаёт память.

export type ParseRequest = { bytes: Uint8Array; password: string };
export type ParseResponse = { pkg: ExportPackage } | { code: ImportErrorCode; detail?: string } | { error: string };

const TIMEOUT_MS = 2 * 60_000;
const HEAP_MB = 1024;

export function parsePackage(bytes: Uint8Array, password: string): Promise<ExportPackage> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./parse-worker.ts', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: HEAP_MB } });
    w.unref();
    const timer = setTimeout(() => finish(() => reject(new ImportError('FILE_TOO_LARGE', 'разбор не уложился в отведённое время'))), TIMEOUT_MS);
    let done = false;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void w.terminate();
      settle();
    };
    w.on('message', (m: ParseResponse) => finish(() => {
      if ('pkg' in m) resolve(m.pkg);
      else if ('code' in m) reject(new ImportError(m.code, m.detail));
      else reject(new Error(m.error));
    }));
    w.on('error', (e: NodeJS.ErrnoException) => finish(() =>
      reject(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new ImportError('FILE_TOO_LARGE', 'не хватило памяти на разбор') : e)));
    w.on('exit', (code) => finish(() => reject(new Error(`Разбор файла прерван (код ${code})`))));
    w.postMessage({ bytes, password } satisfies ParseRequest);
  });
}
