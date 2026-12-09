import type { ActivityMark, ActivityRepo } from '../../ports.ts';
import type { Db } from './db.ts';

/** user_activity: по строке на пользователя, только последняя отметка (UNLOGGED — см. миграцию users-admin-activity). */
export class PgActivity implements ActivityRepo {
  constructor(private db: Db) {}

  async save(marks: ActivityMark[]) {
    if (!marks.length) return;
    // Одним запросом на всю пачку. Отметка без действия (были только опросы) не затирает записанное действие.
    // EXISTS — пользователь мог быть удалён: внешний ключ не должен ронять всю пачку.
    await this.db.query(
      `INSERT INTO user_activity (user_id, seen_at, at, operation)
       SELECT m.user_id, m.seen_at, m.at, m.operation
       FROM unnest($1::uuid[], $2::timestamptz[], $3::timestamptz[], $4::text[]) AS m(user_id, seen_at, at, operation)
       WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = m.user_id)
       ON CONFLICT (user_id) DO UPDATE
         SET seen_at = excluded.seen_at,
             at = coalesce(excluded.at, user_activity.at),
             operation = coalesce(excluded.operation, user_activity.operation)`,
      [marks.map((m) => m.userId), marks.map((m) => m.seenAt), marks.map((m) => m.at), marks.map((m) => m.operation)],
    );
  }
}
