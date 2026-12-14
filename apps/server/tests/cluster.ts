import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import pg from 'pg';

// Только собственный временный кластер. Приложение, PGHOST и рабочая база не участвуют.
export async function cluster(bin: string) {
  const socket = createServer();
  await new Promise<void>((ok, fail) => socket.on('error', fail).listen(0, '127.0.0.1', ok));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  const { port } = address;
  await new Promise<void>((ok) => socket.close(() => ok()));
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'ds-pg-test-'));
  const data = join(dir, 'data');
  const password = randomBytes(32).toString('hex');
  const run = (name: string, args: string[]) => execFileSync(
    join(resolve(bin), name + (process.platform === 'win32' ? '.exe' : '')), args,
    { windowsHide: true, stdio: name === 'pg_ctl' ? 'ignore' : 'pipe', timeout: 60000 },
  );
  const connection = { host: '127.0.0.1', user: 'p1_test', database: 'postgres', port, password, ssl: false };
  const pool = new pg.Pool({ ...connection, max: 6 });
  let started = false;
  async function close() {
    await pool.end();
    if (started) run('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop']);
    if (dirname(realpathSync(dir)) === root && realpathSync(dir) === dir) rmSync(dir, { recursive: true, force: true });
  }
  try {
    const file = join(dir, 'password');
    writeFileSync(file, password + '\n', { mode: 0o600 });
    run('initdb', ['-D', data, '-U', 'p1_test', '-E', 'UTF8', '--locale=C', '--auth=scram-sha-256', '--pwfile', file]);
    rmSync(file);
    run('pg_ctl', ['-D', data, '-l', join(dir, 'server.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start']);
    started = true;
    await pool.query('CREATE EXTENSION pg_trgm');
    const migrations = resolve('packages/db/migrations');
    for (const name of readdirSync(migrations).filter(n => n.endsWith('.sql')).sort()) {
      const sql = readFileSync(join(migrations, name), 'utf8').split('-- Down Migration')[0]!;
      await pool.query(sql);
    }
    return { pool, close, client: () => new pg.Client(connection) };
  } catch (e) {
    await close();
    throw e;
  }
}
