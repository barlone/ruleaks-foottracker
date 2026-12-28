import { isUuid } from '@ft/shared';
import { TaskBusy, type BotNotification, type Task, type TaskClaimer, type TaskEnd, type TaskRepo, type TaskState } from '../../ports.ts';
import { iso, json, tx, type Db } from './db.ts';

// Очередь длительных заданий в базе сайта (миграция 20261206180000_tasks). Захват и продление аренды — по одному
// запросу, итог с уведомлением — одна транзакция. Запросы исполнителя ограничены его именем
// (runner = $…): задание, перехваченное после истёкшей аренды, прежний исполнитель изменить не может.

interface Row {
  id: string;
  kind: string;
  owner_id: string;
  state: TaskState;
  params: unknown;
  progress: unknown;
  error: string | null;
  attempts: number;
  runner: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

/** Всё, кроме plan: он бывает в мегабайты и читается отдельно. */
const COLS = 'id, kind, owner_id, state, params, progress, error, attempts, runner, created_at, started_at, finished_at';

const task = (r: Row): Task => ({
  id: r.id,
  kind: r.kind,
  ownerId: r.owner_id,
  state: r.state,
  params: r.params,
  progress: r.progress,
  error: r.error,
  attempts: r.attempts,
  runner: r.runner,
  createdAt: r.created_at.toISOString(),
  startedAt: iso(r.started_at),
  finishedAt: iso(r.finished_at),
});

export class PgTasks implements TaskRepo {
  constructor(private db: Db) {}

  async create(t: Pick<Task, 'id' | 'kind' | 'ownerId' | 'params' | 'progress'> & { plan: unknown; siteDelayMs?: number }) {
    try {
      const r = await this.db.query<Row>(
        `INSERT INTO tasks (id, kind, owner_id, params, plan, progress, site_after)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, now() + $7::int * interval '1 millisecond')
         RETURNING ${COLS}`,
        [t.id, t.kind, t.ownerId, json(t.params), json(t.plan), json(t.progress), Math.max(0, Math.round(t.siteDelayMs ?? 0))],
      );
      return task(r.rows[0]!);
    } catch (e) {
      // Уникальный индекс tasks_one_active_idx: незавершённое задание этого вида у владельца уже есть.
      const err = e as { code?: string; constraint?: string };
      if (err.code === '23505' && err.constraint === 'tasks_one_active_idx') throw new TaskBusy();
      throw e;
    }
  }

  async get(id: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM tasks WHERE id = $1`, [id]);
    return r.rows[0] ? task(r.rows[0]) : null;
  }

  async latest(ownerId: string, kind: string) {
    if (!isUuid(ownerId)) return null;
    const r = await this.db.query<Row & { dismissed_at: Date | null }>(
      `SELECT ${COLS}, dismissed_at FROM tasks WHERE owner_id = $1 AND kind = $2 ORDER BY created_at DESC LIMIT 1`,
      [ownerId, kind],
    );
    const row = r.rows[0];
    return row && !row.dismissed_at ? task(row) : null;
  }

  async claim(runner: string, kinds: readonly string[], limit: number, leaseMs: number, who: TaskClaimer) {
    if (limit <= 0 || !kinds.length) return [];
    const site = 'site' in who;
    const owner = site ? null : who.ownerId;
    if (owner !== null && !isUuid(owner)) return [];
    // Отбор — отдельным шагом (MATERIALIZED): LIMIT с SKIP LOCKED внутри IN (…) планировщик вправе выполнить не раз.
    // В SET справа — прежние значения строки: attempts растёт только у задания, взятого после истёкшей аренды.
    const r = await this.db.query<Row & { prev_runner: string | null }>(
      `WITH pick AS MATERIALIZED (
         SELECT id, runner FROM tasks
         WHERE kind = ANY($2::text[])
           AND ((state = 'queued' AND (NOT $5::boolean OR site_after <= now())) OR (state = 'running' AND lease_until < now()))
           AND ($6::uuid IS NULL OR owner_id = $6::uuid)
         ORDER BY created_at LIMIT $3 FOR UPDATE SKIP LOCKED
       )
       UPDATE tasks t SET
         state = 'running', runner = $1, lease_until = now() + $4::int * interval '1 millisecond',
         attempts = t.attempts + (t.state = 'running')::int, started_at = COALESCE(t.started_at, now())
       FROM pick WHERE t.id = pick.id
       RETURNING ${COLS.split(', ').map((c) => `t.${c}`).join(', ')}, pick.runner AS prev_runner`,
      [runner, [...kinds], limit, leaseMs, site, owner],
    );
    return r.rows.map((x) => ({ ...task(x), prevRunner: x.prev_runner })).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async plan(id: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<{ plan: unknown }>('SELECT plan FROM tasks WHERE id = $1', [id]);
    return r.rows[0]?.plan ?? null;
  }

  async beat(id: string, runner: string, leaseMs: number, progress?: unknown) {
    const p = progress === undefined ? null : json(progress);
    const r = await this.db.query<{ cancel_requested: boolean }>(
      `UPDATE tasks SET
         lease_until = now() + $3::int * interval '1 millisecond',
         progress = COALESCE($4::jsonb, progress),
         attempts = CASE WHEN $4::jsonb IS NULL THEN attempts ELSE 0 END
       WHERE id = $1 AND runner = $2 AND state = 'running'
       RETURNING cancel_requested`,
      [id, runner, leaseMs, p],
    );
    const row = r.rows[0];
    return !row ? 'lost' : row.cancel_requested ? 'cancel' : 'ok';
  }

  async hold(id: string, runner: string) {
    const r = await this.db.query(`SELECT 1 FROM tasks WHERE id = $1 AND runner = $2 AND state = 'running' FOR UPDATE`, [id, runner]);
    return (r.rowCount ?? 0) > 0;
  }

  async finish(id: string, runner: string, end: TaskEnd, notify?: BotNotification) {
    // Итог и уведомление владельцу — одной транзакцией; NOTIFY уходит при фиксации (как в PgNotifier).
    return tx(this.db, async (c) => {
      const r = await c.query<{ owner_id: string }>(
        `UPDATE tasks SET
           state = $3::task_state, error = $4, progress = $5::jsonb, plan = NULL,
           runner = NULL, lease_until = NULL, finished_at = now()
         WHERE id = $1 AND runner = $2 AND state = 'running'
         RETURNING owner_id`,
        [id, runner, end.state, end.error, json(end.progress)],
      );
      const row = r.rows[0];
      if (!row) return false;
      if (notify) {
        await c.query(
          `WITH n AS (
             INSERT INTO bot_notifications (user_id, text, button_text, button_url) VALUES ($1, $2, $3, $4) RETURNING id
           )
           SELECT pg_notify('bot_notifications', '') FROM n`,
          [row.owner_id, notify.text.slice(0, 4096), notify.button?.text.slice(0, 64) ?? null, notify.button?.url ?? null],
        );
      }
      return true;
    });
  }

  release(runner: string) {
    return this.back(runner, 0);
  }

  requeue(id: string, runner: string, siteDelayMs: number) {
    return this.back(runner, siteDelayMs, id);
  }

  /** Задания исполнителя (id — только это) обратно в очередь; siteDelayMs — сколько их не берёт сам сайт. */
  private async back(runner: string, siteDelayMs: number, id: string | null = null) {
    // Задание, которое владелец уже просил отменить, в очередь не возвращается.
    await this.db.query(
      `UPDATE tasks SET
         state = CASE WHEN cancel_requested THEN 'cancelled'::task_state ELSE 'queued'::task_state END,
         finished_at = CASE WHEN cancel_requested THEN now() ELSE finished_at END,
         plan = CASE WHEN cancel_requested THEN NULL ELSE plan END,
         site_after = now() + $2::int * interval '1 millisecond',
         runner = NULL, lease_until = NULL
       WHERE runner = $1 AND state = 'running' AND ($3::uuid IS NULL OR id = $3::uuid)`,
      [runner, siteDelayMs, id],
    );
  }

  async cancel(id: string, ownerId: string) {
    if (!isUuid(id)) return null;
    // В очереди — отменено сразу (исполнителя у задания нет), идущему — флаг: исполнитель увидит его при продлении аренды.
    const r = await this.db.query<{ state: TaskState }>(
      `UPDATE tasks SET
         cancel_requested = true,
         state = CASE WHEN state = 'queued' THEN 'cancelled'::task_state ELSE state END,
         finished_at = CASE WHEN state = 'queued' THEN now() ELSE finished_at END,
         plan = CASE WHEN state = 'queued' THEN NULL ELSE plan END
       WHERE id = $1 AND owner_id = $2 AND state IN ('queued', 'running')
       RETURNING state`,
      [id, ownerId],
    );
    const row = r.rows[0];
    return !row ? null : row.state === 'cancelled' ? 'cancelled' : 'requested';
  }

  async dismiss(id: string, ownerId: string) {
    if (!isUuid(id)) return false;
    const r = await this.db.query(
      `UPDATE tasks SET dismissed_at = now() WHERE id = $1 AND owner_id = $2 AND state NOT IN ('queued', 'running') AND dismissed_at IS NULL`,
      [id, ownerId],
    );
    return (r.rowCount ?? 0) > 0;
  }
}
