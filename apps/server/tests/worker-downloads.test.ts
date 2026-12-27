import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import type { Deps } from '../src/ports.ts';

const dir = mkdtempSync(join(tmpdir(), 'ft-worker-builds-'));
process.env.FT_CONFIG = resolve('apps/server/tests/test.ini');
process.env.FT_CONFIG_WORKERS = 'true';
process.env.FT_WORKERS_DOWNLOADS_DIR = dir;
const { config } = await import('../src/config.ts');
const { registerWorkerDownloads, workerBuilds } = await import('../src/worker-downloads.ts');
const { WORKER_BUILDS, workerDownloadUrl } = await import('@ft/shared');

test('a worker build is listed and downloaded only by a logged-in user', async (t) => {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const build = WORKER_BUILDS[0]!;
  const app = Fastify();
  await app.register(cookie, { secret: config.cookieSecret });
  const deps = { sessions: { get: async (id: string) => (id === 's' ? { userId: 'u' } : null) }, soloUserId: 'u' } as unknown as Deps;
  registerWorkerDownloads(app, deps);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const headers = { cookie: `${config.sessionCookie}=${encodeURIComponent(app.signCookie('s'))}` };
  const url = base + workerDownloadUrl(build.id);

  // Файла нет — варианта нет ни в списке, ни по ссылке.
  assert.deepEqual(await workerBuilds(), []);
  assert.equal((await fetch(url, { headers })).status, 404);

  const body = Buffer.from('MZ' + 'x'.repeat(5000));
  writeFileSync(join(dir, build.file), body);
  writeFileSync(join(dir, 'secret.txt'), 'не сборка');
  const sha = createHash('sha256').update(body).digest('hex');
  const [view] = await workerBuilds();
  assert.deepEqual({ id: view!.id, file: view!.file, size: view!.size, sha256: view!.sha256 }, { id: build.id, file: build.file, size: body.length, sha256: sha });

  assert.equal((await fetch(url)).status, 401);
  const res = await fetch(url, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-disposition'), `attachment; filename="${build.file}"`);
  assert.equal(res.headers.get('content-length'), String(body.length));
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(body));
  assert.equal((await fetch(url, { headers: { ...headers, 'if-none-match': res.headers.get('etag')! } })).status, 304);

  // Из запроса приходит id варианта, а не имя файла: ничего другого из папки не отдаётся.
  for (const bad of ['secret.txt', '..%2Fsecret.txt', build.file, 'nope']) {
    assert.equal((await fetch(`${base}${workerDownloadUrl('x').slice(0, -1)}${bad}`, { headers })).status, 404, bad);
  }

  // Файл заменили — отдаётся новый, sha256 пересчитан.
  const next = Buffer.from('MZ' + 'y'.repeat(7000));
  writeFileSync(join(dir, build.file), next);
  utimesSync(join(dir, build.file), new Date(), new Date(Date.now() + 5000));
  assert.equal((await workerBuilds())[0]!.sha256, createHash('sha256').update(next).digest('hex'));
  assert.ok(Buffer.from(await (await fetch(url, { headers })).arrayBuffer()).equals(next));
});
