import type { LeakImageField, SearchJob, SearchPindex, SearchSection } from '@ft/shared';
import { isUuid } from '@ft/shared';
import type { SearchJobInternals, SearchRepo } from '../../ports.ts';
import { json, tx, type Db, type Tx } from './db.ts';

// История поиска и снимки ответов шлюза (таблица search_jobs).
// «Очистить историю» удаляет записи; снимки, прикреплённые к досье (pinned), только скрывает (hidden_at): они нужны
// дальше. Сохранённые для редактирования данные (saved — правленая копия result) при очистке удаляются.
// Снимок держится, пока на него ссылается хотя бы одно неудалённое досье; убрали последнее — releaseSnapshots.

interface Row {
  id: string;
  user_id: string;
  section: SearchJob['section'];
  kind: string;
  query: string;
  deep: boolean;
  params: Record<string, string>;
  state: SearchJob['state'];
  error: string | null;
  candidates: string[] | null;
  result: unknown;
  gateway_service: SearchJobInternals['gatewayService'];
  gateway_job_id: string | null;
  started_at: Date;
  has_saved: boolean;
  /** Только в get(). */
  saved?: unknown;
}

const COLS = `id, user_id, section, kind, query, deep, params, state, error, candidates, result, gateway_service, gateway_job_id, started_at,
  (saved IS NOT NULL) AS has_saved`;

const toJob = (r: Row): SearchJob => ({
  id: r.id,
  section: r.section,
  kind: r.kind,
  query: r.query,
  deep: r.deep,
  params: r.params ?? {},
  state: r.state,
  error: r.error,
  candidates: r.candidates,
  result: r.result ?? null,
  startedAt: r.started_at.toISOString(),
  ...(r.has_saved ? { saved: true } : {}),
});

/** Снимки, на которые ссылаются неудалённые досье, из числа $1 (uuid[]). */
const IN_DOSSIERS = `SELECT lower(i.data->>'searchId') FROM dossier_items i JOIN dossiers d ON d.id = i.dossier_id AND d.deleted_at IS NULL
  WHERE i.type = 'snapshot' AND lower(i.data->>'searchId') = ANY($1::uuid[]::text[])`;

/**
 * Снимки поиска, которые могли стать не нужны досье (элемент или досье удалили, импорт перезаписал). Ни одно досье на
 * снимок больше не ссылается — уже убранный из истории удаляется вместе с ответом шлюза, видимый в ней становится
 * обычным поиском. Сначала блокировка, потом проверка ссылок отдельным запросом: досье, в которое снимок добавляют
 * в это же время, закрепляет его той же строкой (insertItems).
 */
export async function releaseSnapshots(c: Tx, ids: readonly (string | null | undefined)[]): Promise<void> {
  const list = [...new Set(ids.filter((id): id is string => !!id && isUuid(id)))].map((id) => id.toLowerCase());
  if (!list.length) return;
  await c.query('SELECT id FROM search_jobs WHERE id = ANY($1::uuid[]) AND pinned ORDER BY id FOR UPDATE', [list]);
  await c.query(
    `WITH unused AS (
       SELECT id FROM search_jobs WHERE id = ANY($1::uuid[]) AND pinned AND id::text NOT IN (${IN_DOSSIERS})
     ), gone AS (
       DELETE FROM search_jobs WHERE id IN (SELECT id FROM unused) AND hidden_at IS NOT NULL
     )
     UPDATE search_jobs SET pinned = false WHERE id IN (SELECT id FROM unused) AND hidden_at IS NULL`,
    [list],
  );
}

export class PgSearches implements SearchRepo {
  constructor(private db: Db) {}

  async release(ids: string[]) {
    await tx(this.db, (c) => releaseSnapshots(c, ids));
  }

  async create(job: Omit<SearchJob, 'id'> & SearchJobInternals) {
    const finished = job.state === 'done' || job.state === 'failed';
    const r = await this.db.query<Row>(
      `INSERT INTO search_jobs (user_id, section, kind, query, deep, params, state, error, candidates, result,
                                gateway_service, gateway_job_id, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb, $11, $12, $13, CASE WHEN $14::boolean THEN now() END)
       RETURNING ${COLS}`,
      [
        job.userId, job.section, job.kind, job.query, job.deep, json(job.params), job.state, job.error, job.candidates,
        job.result === null || job.result === undefined ? null : json(job.result),
        job.gatewayService, job.gatewayJobId, job.startedAt, finished,
      ],
    );
    return toJob(r.rows[0]!);
  }

  async get(id: string, userId: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<Row>(`SELECT ${COLS}, saved FROM search_jobs WHERE id = $1 AND user_id = $2`, [id, userId]);
    const row = r.rows[0];
    return row
      ? { ...toJob(row), userId: row.user_id, gatewayJobId: row.gateway_job_id, gatewayService: row.gateway_service, savedResult: row.saved ?? null }
      : null;
  }

  async permitsScans(jobId: string, userId: string, ids: string[], field: LeakImageField = 'scans') {
    if (!isUuid(jobId) || !ids.length || !ids.every(isUuid)) return false;
    const r = await this.db.query(
      `SELECT 1 FROM search_jobs
       WHERE id = $1 AND user_id = $2 AND hidden_at IS NULL AND state = 'done'
         AND section IN ('attr', 'geo') AND NOT deep
         AND $3::text[] <@ ARRAY(
           SELECT lower(s #>> '{}') FROM jsonb_path_query(result, $4::jsonpath) AS s
         )`,
      [jobId, userId, ids, `$.job.leaks[*].tuples[*].${field}[*]`],
    );
    return r.rowCount === 1;
  }

  async setSaved(id: string, userId: string, data: unknown) {
    if (!isUuid(id)) return;
    await this.db.query(`UPDATE search_jobs SET saved = $3::jsonb WHERE id = $1 AND user_id = $2`, [
      id, userId, data === null || data === undefined ? null : json(data),
    ]);
  }

  async pindex(id: string, userId: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<{ pindex: SearchPindex | null }>('SELECT pindex FROM search_jobs WHERE id = $1 AND user_id = $2', [id, userId]);
    return r.rows[0]?.pindex ?? null;
  }

  async setPindex(id: string, userId: string, data: SearchPindex) {
    if (!isUuid(id)) return false;
    const r = await this.db.query('UPDATE search_jobs SET pindex = $3::jsonb WHERE id = $1 AND user_id = $2', [id, userId, json(data)]);
    return r.rowCount === 1;
  }

  async update(id: string, patch: Partial<SearchJob> & Partial<SearchJobInternals>) {
    if (!isUuid(id)) return;
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown, cast = '') => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}${cast}`);
    };
    if (patch.state !== undefined) {
      set('state', patch.state);
      if (patch.state === 'done' || patch.state === 'failed') sets.push('finished_at = now()');
    }
    if (patch.error !== undefined) set('error', patch.error);
    if (patch.result !== undefined) set('result', patch.result === null ? null : json(patch.result), '::jsonb');
    if (patch.candidates !== undefined) set('candidates', patch.candidates);
    if (patch.gatewayJobId !== undefined) set('gateway_job_id', patch.gatewayJobId);
    if (!sets.length) return;
    vals.push(id);
    await this.db.query(`UPDATE search_jobs SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
  }

  async listRecent(userId: string, section: SearchSection, limit: number) {
    // Для списка истории ответ шлюза не нужен — он бывает большим.
    const r = await this.db.query<Row>(
      `SELECT ${COLS.replace('result', 'NULL::jsonb AS result')} FROM search_jobs
       WHERE user_id = $1 AND section = $2 AND hidden_at IS NULL
       ORDER BY started_at DESC LIMIT $3`,
      [userId, section, limit],
    );
    return r.rows.map(toJob);
  }

  async importSnapshot(userId: string, job: Omit<SearchJob, 'id'>) {
    // Время в файле — с точностью до миллисекунд (toISOString), в базе — до микросекунд.
    const same = await this.db.query<{ id: string }>(
      `UPDATE search_jobs SET pinned = true
       WHERE id = (SELECT id FROM search_jobs WHERE user_id = $1 AND section = $2 AND kind = $3 AND query = $4 AND deep = $5
                     AND date_trunc('milliseconds', started_at) = $6::timestamptz LIMIT 1)
       RETURNING id`,
      [userId, job.section, job.kind, job.query, job.deep, job.startedAt],
    );
    if (same.rows[0]) return same.rows[0].id;
    const r = await this.db.query<{ id: string }>(
      `INSERT INTO search_jobs (user_id, section, kind, query, deep, params, state, error, candidates, result,
                                gateway_service, started_at, finished_at, pinned, hidden_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb, $11, $12, now(), true, now())
       RETURNING id`,
      [
        userId, job.section, job.kind, job.query, job.deep, json(job.params), job.state, job.error, job.candidates,
        job.result === null || job.result === undefined ? null : json(job.result), job.section === 'tg' ? 'tgcmnts' : 'ruleaks', job.startedAt,
      ],
    );
    return r.rows[0]!.id;
  }

  async clear(userId: string, section: SearchSection) {
    // Запрос и найденное удаляются из базы, а не прячутся. Остаются только снимки, прикреплённые к досье: на них
    // ссылается досье, из истории они лишь скрываются. Заодно уходит то, что прежние очистки только скрыли, и снимки
    // досье, которых больше нет.
    return tx(this.db, async (c) => {
      const pinned = await c.query<{ id: string }>('SELECT id FROM search_jobs WHERE user_id = $1 AND section = $2 AND pinned', [userId, section]);
      await releaseSnapshots(c, pinned.rows.map((x) => x.id));
      const r = await c.query<{ n: number }>(
        `WITH gone AS (
           DELETE FROM search_jobs WHERE user_id = $1 AND section = $2 AND NOT pinned RETURNING hidden_at
         ), kept AS (
           UPDATE search_jobs SET hidden_at = now(), saved = NULL
           WHERE user_id = $1 AND section = $2 AND pinned AND hidden_at IS NULL RETURNING id
         )
         SELECT ((SELECT count(*) FROM gone WHERE hidden_at IS NULL) + (SELECT count(*) FROM kept))::int AS n`,
        [userId, section],
      );
      return r.rows[0]!.n;
    });
  }
}
