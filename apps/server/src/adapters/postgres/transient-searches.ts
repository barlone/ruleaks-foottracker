import { json, tx, type Db } from './db.ts';

type Kind = 'pages' | 'email' | 'google';
interface Snapshot { id: string; startedAt: string; state: string }

/** Паузы перед повторами записи итога: база могла быть недоступна несколько минут. */
const RETRY_MS = [2_000, 15_000, 60_000, 300_000];

/** Храним начальное состояние и итог. Промежуточный прогресс доступен в процессе исполнителя. */
export class TransientSearches {
  constructor(private db: Db, private retryMs: readonly number[] = RETRY_MS) {}

  async track<T extends Snapshot & { userId: string; onFinish?: () => void }>(
    kind: Kind, jobs: Map<string, T>, job: T, view: (job: T) => Snapshot, summary: (job: T) => Snapshot,
  ) {
    try {
      await this.start(job.userId, kind, view(job), summary(job));
    } catch (err) {
      jobs.delete(job.id);
      throw err;
    }
    // Итог не записан — строка в базе осталась бы running, и страница, когда задание уйдёт из памяти, ждала бы его
    // вечно. Поэтому запись повторяется, а если не удалась совсем — поиск закрывается без результата.
    const persist = async (attempt = 0): Promise<void> => {
      try {
        // Строки уже нет (вытеснена более новыми поисками) — писать некуда, задание доживает в памяти.
        if (!await this.finish(job.userId, kind, view(job), summary(job))) return;
        // После записи читаем из PostgreSQL, в том числе для продления TTL при просмотре.
        jobs.delete(job.id);
      } catch (err) {
        console.warn('search history', err instanceof Error ? err.message : err);
        const pause = this.retryMs[attempt];
        if (pause !== undefined) setTimeout(() => void persist(attempt + 1), pause).unref();
        else await this.interrupt(job.id).catch((e: Error) => console.warn('search history', e.message));
      }
    };
    job.onFinish = () => void persist();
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

  /** Итог записать не удалось: поиск закрывается так же, как прерванный перезапуском сервера. */
  private async interrupt(id: string) {
    await this.db.query(`UPDATE transient_searches
      SET snapshot = snapshot || jsonb_build_object('state','cancelled','finishedAt',now()),
          summary = summary || '{"state":"cancelled"}'::jsonb, expires_at = now() + interval '1 hour'
      WHERE id = $1 AND snapshot->>'state' = 'running'`, [id]);
  }

  async sweep() {
    await this.db.query(`DELETE FROM transient_searches
      WHERE expires_at <= now() AND snapshot->>'state' <> 'running'`);
  }

  async start(user: string, kind: Kind, view: Snapshot, summary: Snapshot) {
    await tx(this.db, async c => {
      await c.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [user]);
      await c.query(`INSERT INTO transient_searches(id,user_id,kind,started_at,expires_at,snapshot,summary)
        VALUES ($1,$2,$3,$4,now() + interval '1 hour',$5,$6)`, [view.id, user, kind, view.startedAt, json(view), json(summary)]);
      await c.query(`DELETE FROM transient_searches WHERE id IN (
        SELECT id FROM transient_searches WHERE user_id=$1 AND kind=$2
        ORDER BY started_at DESC, id DESC OFFSET 20)`, [user, kind]);
    });
  }

  /** false — записывать некуда: строки уже нет или она закрыта. */
  async finish(user: string, kind: Kind, view: Snapshot, summary: Snapshot): Promise<boolean> {
    const result = await this.db.query(`UPDATE transient_searches SET snapshot=$4, summary=$5, expires_at=now() + interval '1 hour'
      WHERE id=$1 AND user_id=$2 AND kind=$3 AND snapshot->>'state' = 'running'`, [view.id, user, kind, json(view), json(summary)]);
    return !!result.rowCount;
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
