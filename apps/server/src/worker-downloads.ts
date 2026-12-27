import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { WORKER_BUILDS, WORKER_DOWNLOAD_PATH, type WorkerBuildView } from '@ft/shared';
import { appConfig } from './config.ts';
import type { Deps } from './ports.ts';
import { sessionOf } from './trpc.ts';

// Установщики dsStalkerWorker для окна «Воркеры»: файлы лежат в [workers] downloads-dir, их туда кладёт
// администратор сервера. Сайт их не собирает и не меняет.
// Отдаются только вошедшим пользователям; имя файла берётся из WORKER_BUILDS по id — пути из запроса нет.

interface Known {
  size: number;
  mtimeMs: number;
  sha256: string;
}

/** sha256 считается один раз на версию файла (размер + время изменения): файл — десятки мегабайт. */
const known = new Map<string, Promise<Known>>();

function hashFile(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', (d) => hash.update(d)).on('error', fail).on('end', () => done(hash.digest('hex')));
  });
}

async function fileOf(id: string): Promise<{ path: string; view: WorkerBuildView } | null> {
  const dir = appConfig.workers.downloadsDir;
  const build = WORKER_BUILDS.find((b) => b.id === id);
  if (!dir || !build) return null;
  const path = join(dir, build.file);
  const s = await stat(path).catch(() => null);
  if (!s?.isFile() || s.size === 0) return null;
  let entry = await known.get(path)?.catch(() => null);
  if (!entry || entry.size !== s.size || entry.mtimeMs !== s.mtimeMs) {
    const fresh = hashFile(path).then((sha256) => ({ size: s.size, mtimeMs: s.mtimeMs, sha256 }));
    known.set(path, fresh);
    entry = await fresh.catch(() => null);
    if (!entry) return null;
  }
  return { path, view: { ...build, size: entry.size, updatedAt: new Date(entry.mtimeMs).toISOString(), sha256: entry.sha256 } };
}

/** Варианты, файлы которых есть на сервере, в порядке WORKER_BUILDS. Пусто — скачивать нечего (или папка не задана). */
export async function workerBuilds(): Promise<WorkerBuildView[]> {
  if (!appConfig.workers.enabled || !appConfig.workers.downloadsDir) return [];
  const found = await Promise.all(WORKER_BUILDS.map((b) => fileOf(b.id)));
  return found.flatMap((f) => (f ? [f.view] : []));
}

export function registerWorkerDownloads(app: FastifyInstance, deps: Deps) {
  if (!appConfig.workers.enabled || !appConfig.workers.downloadsDir) return;
  app.get(`${WORKER_DOWNLOAD_PATH}/:id`, async (req, reply) => {
    if ((await sessionOf(deps, req)).userId === null) return reply.code(401).send({ error: 'NO_SESSION' });
    const f = await fileOf((req.params as { id: string }).id);
    if (!f) return reply.code(404).send({ error: 'NOT_FOUND' });
    const etag = `"${f.view.sha256}"`;
    reply.header('ETag', etag).header('Cache-Control', 'private, no-cache').header('X-Content-Type-Options', 'nosniff');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    console.log(`воркер: сборка ${f.view.id} (${f.view.size} байт) скачивается`);
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Length', f.view.size)
      .header('Content-Disposition', `attachment; filename="${f.view.file}"`)
      .send(createReadStream(f.path, { end: f.view.size - 1 }));
  });
}
