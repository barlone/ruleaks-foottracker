import type { Db } from './db.ts';
import { tx } from './db.ts';

type Kind = 'pages' | 'email' | 'google';
interface Snapshot { id: string; startedAt: string; state: string }

/** Храним начальное состояние и итог. Промежуточный прогресс доступен в процессе исполнителя. */
export class TransientSearches {
  constructor(private db: Db) {}

  async track<T extends Snapshot & { userId: string; onFinish?: () => void }>(
    kind: Kind, jobs: Map<string, T>, job: T, view: (job: T) => Snapshot, summary: (job: T) => Snapshot,
  ) {
    try {
      await this.start(job.userId, kind, view(job), summary(job));
    } catch (err) {
      jobs.delete(job.id);
      throw err;
    }
    const persist = async () => {
      try {
        await this.finish(job.userId, kind, view(job), summary(job));
        // После записи читаем из PostgreSQL, в том числе для продления TTL при просмотре.
        jobs.delete(job.id);
      } catch (err) {
        console.warn('search history', err);
      }
    };
    job.onFinish = persist;
    // Другой запрос мог отменить задание во время INSERT.
    if (job.state !== 'running') await persist();
  }

  /** Только после получения исключительной блокировки сервера. Не повторяем прерванные внешние запросы. */
  async recover() {
    await this.db.query(`UPDATE transient_searches
      SET snapshot = snapshot || jsonb_build_object('state','cancelled','finishedAt',now()),
          summary = summary || '{"state":"cancelled"}'::jsonb
      WHERE snapshot->>'state' = 'running'`);
  }

  async sweep() {
    await this.db.query(`DELETE FROM transient_searches
      WHERE expires_at <= now() AND snapshot->>'state' <> 'running'`);
  }

  async start(user: string, kind: Kind, view: Snapshot, summary: Snapshot) {
    await tx(this.db, async c => {
      await c.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [user]);
      await c.query(`INSERT INTO transient_searches(id,user_id,kind,started_at,expires_at,snapshot,summary)
        VALUES ($1,$2,$3,$4,now() + interval '1 hour',$5,$6)`, [view.id, user, kind, view.startedAt, view, summary]);
      await c.query(`DELETE FROM transient_searches WHERE id IN (
        SELECT id FROM transient_searches WHERE user_id=$1 AND kind=$2
        ORDER BY started_at DESC, id DESC OFFSET 20)`, [user, kind]);
    });
  }

  async finish(user: string, kind: Kind, view: Snapshot, summary: Snapshot) {
    const result = await this.db.query(`UPDATE transient_searches SET snapshot=$4, summary=$5, expires_at=now() + interval '1 hour'
      WHERE id=$1 AND user_id=$2 AND kind=$3 AND snapshot->>'state' = 'running'`, [view.id, user, kind, view, summary]);
    if (!result.rowCount) throw new Error('Search snapshot no longer active');
  }

  async get<T extends Snapshot>(user: string, kind: Kind, id: string): Promise<T | null> {
    const r = await this.db.query<{ snapshot: T }>(`UPDATE transient_searches SET expires_at=now() + interval '1 hour'
      WHERE user_id=$1 AND kind=$2 AND id=$3 AND expires_at>now() RETURNING snapshot`, [user, kind, id]);
    return r.rows[0]?.snapshot ?? null;
  }

  async recent<T extends Snapshot>(user: string, kind: Kind, local: T[]) {
    const r = await this.db.query<{ summary: T }>(`SELECT summary FROM transient_searches
      WHERE user_id=$1 AND kind=$2 AND expires_at>now() ORDER BY started_at DESC LIMIT 20`, [user, kind]);
    const byId = new Map(r.rows.map(({ summary }) => [summary.id, summary]));
    for (const job of local) byId.set(job.id, job);
    return [...byId.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 20);
  }
}
