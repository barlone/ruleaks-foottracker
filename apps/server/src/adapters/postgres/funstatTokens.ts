import { isUuid } from '@ft/shared';
import { Conflict, type FunstatTokenCreate, type FunstatTokenPatch, type FunstatTokenRecord, type FunstatTokenRepo } from '../../ports.ts';
import type { FunstatCheck } from '../../funstat/request.ts';
import { iso, type Db } from './db.ts';

// JWT токены API FunStat (миграция 20261215120000_funstat-tokens). Значение токена отсюда уходит только серверу.

interface Row {
  id: string;
  token: string;
  note: string;
  enabled: boolean;
  rate_limit: number;
  expires_on: string | null;
  check_state: FunstatTokenRecord['checkState'];
  check_code: number | null;
  check_error: string | null;
  checked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

// expires_on — текстом: node-postgres сделал бы из date полночь в поясе сервера.
const COLS = 'id, token, note, enabled, rate_limit, expires_on::text, check_state, check_code, check_error, checked_at, created_at, updated_at';

const record = (r: Row): FunstatTokenRecord => ({
  id: r.id, token: r.token, note: r.note, enabled: r.enabled, rateLimit: r.rate_limit, expiresOn: r.expires_on,
  checkState: r.check_state, checkCode: r.check_code, checkError: r.check_error, checkedAt: iso(r.checked_at),
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});

/** Такой токен уже есть в таблице (UNIQUE token). */
const exists = (e: unknown) => ((e as { code?: string })?.code === '23505' ? new Conflict('FUNSTAT_TOKEN_EXISTS') : e);

export class PgFunstatTokens implements FunstatTokenRepo {
  constructor(private db: Db) {}

  async list() {
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM funstat_tokens ORDER BY created_at, id`);
    return r.rows.map(record);
  }

  async get(id: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM funstat_tokens WHERE id = $1`, [id]);
    return r.rows[0] ? record(r.rows[0]) : null;
  }

  async create(t: FunstatTokenCreate, actorId: string) {
    try {
      const r = await this.db.query<Row>(
        `INSERT INTO funstat_tokens (id, token, note, enabled, rate_limit, expires_on, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLS}`,
        [t.id, t.token, t.note, t.enabled, t.rateLimit, t.expiresOn, actorId],
      );
      return record(r.rows[0]!);
    } catch (e) {
      throw exists(e);
    }
  }

  async update(id: string, patch: FunstatTokenPatch) {
    if (!isUuid(id)) return null;
    try {
      // Новый токен — прежняя проверка к нему не относится. $6 — задана ли дата: NULL в $7 значит «снять».
      const r = await this.db.query<Row>(
        `UPDATE funstat_tokens SET
           note = coalesce($2::text, note),
           enabled = coalesce($3::boolean, enabled),
           rate_limit = coalesce($5::integer, rate_limit),
           expires_on = CASE WHEN $6::boolean THEN $7::date ELSE expires_on END,
           check_state = CASE WHEN $4::text IS NULL OR $4 = token THEN check_state END,
           check_code = CASE WHEN $4::text IS NULL OR $4 = token THEN check_code END,
           check_error = CASE WHEN $4::text IS NULL OR $4 = token THEN check_error END,
           checked_at = CASE WHEN $4::text IS NULL OR $4 = token THEN checked_at END,
           token = coalesce($4::text, token)
         WHERE id = $1 RETURNING ${COLS}`,
        [id, patch.note ?? null, patch.enabled ?? null, patch.token ?? null, patch.rateLimit ?? null, patch.expiresOn !== undefined, patch.expiresOn ?? null],
      );
      return r.rows[0] ? record(r.rows[0]) : null;
    } catch (e) {
      throw exists(e);
    }
  }

  async remove(id: string) {
    if (!isUuid(id)) return false;
    const r = await this.db.query(`DELETE FROM funstat_tokens WHERE id = $1`, [id]);
    return (r.rowCount ?? 0) > 0;
  }

  async setCheck(id: string, token: string, c: FunstatCheck) {
    if (!isUuid(id)) return null;
    // token в условии: пока шла проверка, токен могли заменить — итог старого к новому не относится.
    const r = await this.db.query<Row>(
      `UPDATE funstat_tokens SET check_state = $3, check_code = $4, check_error = $5, checked_at = now()
       WHERE id = $1 AND token = $2 RETURNING ${COLS}`,
      [id, token, c.state, c.code, c.error],
    );
    return r.rows[0] ? record(r.rows[0]) : null;
  }
}
