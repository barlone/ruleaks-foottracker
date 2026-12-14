import type pg from 'pg';
import { DatabaseSync } from 'node:sqlite';

const busy = () => new Error('Для этого проекта уже запущен сервер. Остановите предыдущий экземпляр.');

export function localInstance(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN EXCLUSIVE');
    return () => db.close();
  } catch (err) {
    db.close();
    if ((err as { errcode?: number }).errcode === 5) throw busy();
    throw err;
  }
}

/** Отдельная сессия, не из рабочего пула. Потеря сессии снимает блокировку на стороне БД. */
export async function projectInstance(client: pg.Client, lost: () => void) {
  let active = false;
  const disconnected = () => {
    if (active) {
      active = false;
      lost();
    }
  };
  client.on('error', disconnected);
  client.on('end', disconnected);
  const release = async () => {
    active = false;
    await client.end();
  };
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtext('foottracker.server'), 1) AS locked");
    if (!rows[0].locked) throw busy();
    active = true;
    return release;
  } catch (err) {
    await release();
    throw err;
  }
}
