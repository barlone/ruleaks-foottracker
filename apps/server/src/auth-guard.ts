import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tx, type Db } from './adapters/postgres/db.ts';

type Attempt = 'password' | 'pair';
type Nonce = 'link' | 'drive';
export interface AuthGuard {
  reserve(kind: Attempt, ip: string): Promise<string | null>;
  release(kind: Attempt, key: string): Promise<void>;
  consume(kind: Nonce, id: string, expires: number): Promise<boolean>;
  close?(): void;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const total = { password: 60, pair: 30 };
const windowMs = 60_000;

// Резервируем попытку до начала проверки, снимаем только свою и только при успехе.
export function pgGuard(db: Db, clock?: () => number): AuthGuard {
  const now = async (c: Db) => clock ? clock() : Number((await c.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000) AS ms')).rows[0].ms);
  return {
    reserve: (kind, ip) => tx(db, async c => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('auth_guard'), hashtext($1))", [kind]);
      const time = await now(c);
      await c.query('DELETE FROM auth_guard WHERE expires_at <= $1', [time]);
      const actor = digest(ip);
      const r = await c.query('SELECT count(*) AS n, count(*) FILTER (WHERE actor=$2) AS own FROM auth_guard WHERE kind=$1', [kind, actor]);
      if (Number(r.rows[0].n) >= total[kind] || Number(r.rows[0].own) >= 5) return null;
      const key = randomUUID();
      await c.query('INSERT INTO auth_guard VALUES ($1,$2,$3,$4)', [kind, key, actor, time + windowMs]);
      return key;
    }),
    async release(kind, key) {
      await db.query('DELETE FROM auth_guard WHERE kind=$1 AND key_hash=$2', [kind, key]);
    },
    consume: (kind, id, expires) => tx(db, async c => {
      const time = await now(c);
      if (time >= expires) return false;
      await c.query('DELETE FROM auth_guard WHERE expires_at <= $1', [time]);
      const r = await c.query("INSERT INTO auth_guard VALUES ($1,$2,'',$3) ON CONFLICT DO NOTHING", [kind, digest(id), expires]);
      return r.rowCount === 1;
    }),
  };
}

// Демо без PostgreSQL. Состояние счётчиков общее для запусков с тем же конфигом на одной машине.
export function localGuard(path = ':memory:', clock = Date.now): AuthGuard {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS guard(kind TEXT, key_hash TEXT, actor TEXT, expires INTEGER, PRIMARY KEY(kind,key_hash));
    CREATE INDEX IF NOT EXISTS guard_expiry ON guard(expires)`);
  function locked<T>(fn: (now: number) => T) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = clock();
      db.prepare('DELETE FROM guard WHERE expires <= ?').run(now);
      const result = fn(now);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return {
    async reserve(kind, ip) {
      return locked(now => {
        const actor = digest(ip);
        const row = db.prepare('SELECT count(*) AS n, count(*) FILTER (WHERE actor=?) AS own FROM guard WHERE kind=?').get(actor, kind)!;
        if (Number(row.n) >= total[kind] || Number(row.own) >= 5) return null;
        const key = randomUUID();
        db.prepare('INSERT INTO guard VALUES (?,?,?,?)').run(kind, key, actor, now + windowMs);
        return key;
      });
    },
    async release(kind, key) {
      db.prepare('DELETE FROM guard WHERE kind=? AND key_hash=?').run(kind, key);
    },
    async consume(kind, id, expires) {
      return locked(now => expires > now &&
        db.prepare("INSERT OR IGNORE INTO guard VALUES (?,?,'',?)").run(kind, digest(id), expires).changes === 1);
    },
    close: () => db.close(),
  };
}

export function standalonePath(configFile: string | null) {
  const dir = join(homedir(), '.dsstalker');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, digest(configFile ?? process.cwd()) + '.sqlite');
}

export function standaloneGuard(configFile: string | null) {
  return localGuard(standalonePath(configFile));
}
