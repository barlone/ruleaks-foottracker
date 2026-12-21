import { newId, type WaczVerifyView } from '@ft/shared';
import { DriveError } from '../ports.ts';
import { WorkerFilesError } from '../worker-files.ts';
import { DriveLinkError } from './driveLink.ts';
import type { RecordFile } from './recordFile.ts';
import { WaczRefused, rangeSource, verifyWaczResources } from './wacz.ts';

// Проверка sha256 файлов WACZ сохранённого архива (кнопка в «Сведениях об архиве»): архив читается целиком — с Диска
// это весь его объём, — поэтому фоном, с ходом и отменой, а страница опрашивает состояние (in-memory, как
// подключение по ссылке Диска). Готовый ответ помнится по архиву и sha256 его файла: файл неизменяем, второй раз его
// не читают. Права на досье проверяет роутер.

interface VerifyJob extends WaczVerifyView {
  userId: string;
  ctrl: AbortController;
  finishedAt: number | null;
}

const jobs = new Map<string, VerifyJob>();
/** Готовые ответы: ключ — id записи архива + sha256 файла. */
const done = new Map<string, WaczVerifyView['files']>();
const DONE_MAX = 500;
const KEEP_MS = 10 * 60_000;
/** Проверок сразу на пользователя и на процесс: каждая — до гигабайта через сервер. */
const MAX_PER_USER = 2;
const MAX_RUNNING = 4;

/** Отказ запуска: WACZ_VERIFY_BUSY. */
export class VerifyBusy extends Error {
  constructor() {
    super('WACZ_VERIFY_BUSY');
  }
}

function sweep() {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.finishedAt && now - j.finishedAt > KEEP_MS) jobs.delete(id);
}

const view = (j: VerifyJob): WaczVerifyView => ({ id: j.id, state: j.state, bytes: j.bytes, total: j.total, error: j.error, files: j.files });

function errorCode(e: unknown, signal: AbortSignal): string {
  if (signal.aborted) return 'ARCHIVE_CANCELLED';
  if (e instanceof WaczRefused || e instanceof DriveLinkError) return e.message;
  if (e instanceof DriveError) return 'ARCHIVE_FILE_GONE';
  if (e instanceof WorkerFilesError) return e.code;
  return 'WACZ_VERIFY_FAILED';
}

/** Начать проверку (или сразу отдать готовый ответ). Слишком много проверок — VerifyBusy. */
export function startWaczVerify(userId: string, archiveId: string, file: RecordFile): WaczVerifyView {
  sweep();
  const key = `${archiveId}:${file.sha256}`;
  const base = { id: newId(), bytes: 0, total: 0, error: null, files: [], userId, ctrl: new AbortController(), finishedAt: null };
  // Файл по ссылке чужого Диска могли заменить после прошлой проверки — её ответ не переиспользуется.
  const known = file.mutable ? undefined : done.get(key);
  if (known) {
    const job: VerifyJob = { ...base, state: 'done', files: known, finishedAt: Date.now() };
    jobs.set(job.id, job);
    return view(job);
  }
  const running = [...jobs.values()].filter((j) => j.state === 'running');
  if (running.length >= MAX_RUNNING || running.filter((j) => j.userId === userId).length >= MAX_PER_USER) throw new VerifyBusy();
  const job: VerifyJob = { ...base, state: 'running' };
  jobs.set(job.id, job);
  void (async () => {
    try {
      job.files = await verifyWaczResources(
        rangeSource(file.size, (r) => file.open(r)), job.ctrl.signal,
        (total) => { job.total = total; }, (n) => { job.bytes += n; },
      );
      job.state = 'done';
      if (done.size >= DONE_MAX) done.delete(done.keys().next().value!);
      done.set(key, job.files);
    } catch (e) {
      job.state = 'failed';
      job.error = errorCode(e, job.ctrl.signal);
      if (job.error !== 'ARCHIVE_CANCELLED') {
        const detail = (e as { detail?: string }).detail;
        console.warn(`wacz: проверка sha256 не удалась: ${(e as Error).message}${detail ? ` — ${detail}` : ''}`);
      }
    } finally {
      job.finishedAt = Date.now();
    }
  })();
  return view(job);
}

/** Состояние проверки — только тому, кто её начал. */
export function waczVerifyJob(userId: string, id: string): WaczVerifyView | null {
  const j = jobs.get(id);
  return j && j.userId === userId ? view(j) : null;
}

export function cancelWaczVerify(userId: string, id: string) {
  const j = jobs.get(id);
  if (j && j.userId === userId && j.state === 'running') j.ctrl.abort();
}

/** Остановка сервера: чтения прерываются. */
export function stopWaczVerify() {
  for (const j of jobs.values()) if (j.state === 'running') j.ctrl.abort();
}
