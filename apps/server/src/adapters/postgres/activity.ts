import type { ActivityMark, ActivityRepo, ActivityRow, TokenUser } from '../../ports.ts';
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

  async list(): Promise<ActivityRow[]> {
    // По строке на пользователя — больше, чем пользователей, не бывает; предел — на всякий случай.
    const r = await this.db.query<{ user_id: string; tg_id: string; display_name: string; username: string | null; seen_at: Date; at: Date | null; operation: string | null; diag: boolean }>(
      `SELECT a.user_id, u.tg_id::text, u.display_name, u.username, a.seen_at, a.at, a.operation,
              coalesce(u.settings->'diag' = 'true'::jsonb, false) AS diag
       FROM user_activity a JOIN users u ON u.id = a.user_id
       ORDER BY a.seen_at DESC LIMIT 1000`,
    );
    return r.rows.map((x) => ({
      userId: x.user_id, tgId: x.tg_id, displayName: x.display_name, username: x.username,
      seenAt: x.seen_at.toISOString(), at: x.at?.toISOString() ?? null, operation: x.operation, diag: x.diag,
    }));
  }

  async byToken(token: string): Promise<TokenUser[]> {
    const r = await this.db.query<{ id: string; tg_id: string; display_name: string; username: string | null }>(
      `SELECT u.id, u.tg_id::text, u.display_name, u.username
       FROM tokens t JOIN users u ON u.token_id = t.row_id
       WHERE t.token = $1::uuid ORDER BY u.display_name, u.id LIMIT 50`,
      [token],
    );
    return r.rows.map((x) => ({ userId: x.id, tgId: x.tg_id, displayName: x.display_name, username: x.username }));
  }
}
