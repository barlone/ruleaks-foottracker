import { isUuid } from '@ft/shared';
import { Conflict, type VkTokenPatch, type VkTokenRecord, type VkTokenRepo } from '../../ports.ts';
import type { VkCheck } from '../../vk/check.ts';
import { iso, type Db } from './db.ts';

// Нативные токены API VK (миграция 20261209180000_vk-tokens). Значение токена отсюда уходит только серверу.

interface Row {
  id: string;
  token: string;
  note: string;
  enabled: boolean;
  check_state: VkTokenRecord['checkState'];
  check_code: number | null;
  check_error: string | null;
  checked_at: Date | null;
  vk_user_id: string | null;
  vk_user_name: string | null;
  created_at: Date;
  updated_at: Date;
}

const COLS = 'id, token, note, enabled, check_state, check_code, check_error, checked_at, vk_user_id::text, vk_user_name, created_at, updated_at';

const record = (r: Row): VkTokenRecord => ({
  id: r.id, token: r.token, note: r.note, enabled: r.enabled,
  checkState: r.check_state, checkCode: r.check_code, checkError: r.check_error, checkedAt: iso(r.checked_at),
  vkUserId: r.vk_user_id, vkUserName: r.vk_user_name,
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});

/** Такой токен уже есть в таблице (UNIQUE token). */
const exists = (e: unknown) => ((e as { code?: string })?.code === '23505' ? new Conflict('VK_TOKEN_EXISTS') : e);

export class PgVkTokens implements VkTokenRepo {
  constructor(private db: Db) {}

  async list() {
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM vk_tokens ORDER BY created_at, id`);
    return r.rows.map(record);
  }

  async get(id: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM vk_tokens WHERE id = $1`, [id]);
    return r.rows[0] ? record(r.rows[0]) : null;
  }

  async create(t: { id: string; token: string; note: string; enabled: boolean }, actorId: string) {
    try {
      const r = await this.db.query<Row>(
        `INSERT INTO vk_tokens (id, token, note, enabled, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLS}`,
        [t.id, t.token, t.note, t.enabled, actorId],
      );
      return record(r.rows[0]!);
    } catch (e) {
      throw exists(e);
    }
  }

  async update(id: string, patch: VkTokenPatch) {
    if (!isUuid(id)) return null;
    try {
      // Новый токен — прежняя проверка и владелец к нему не относятся.
      const r = await this.db.query<Row>(
        `UPDATE vk_tokens SET
           note = coalesce($2::text, note),
           enabled = coalesce($3::boolean, enabled),
           check_state = CASE WHEN $4::text IS NULL OR $4 = token THEN check_state END,
           check_code = CASE WHEN $4::text IS NULL OR $4 = token THEN check_code END,
           check_error = CASE WHEN $4::text IS NULL OR $4 = token THEN check_error END,
           checked_at = CASE WHEN $4::text IS NULL OR $4 = token THEN checked_at END,
           vk_user_id = CASE WHEN $4::text IS NULL OR $4 = token THEN vk_user_id END,
           vk_user_name = CASE WHEN $4::text IS NULL OR $4 = token THEN vk_user_name END,
           token = coalesce($4::text, token)
         WHERE id = $1 RETURNING ${COLS}`,
        [id, patch.note ?? null, patch.enabled ?? null, patch.token ?? null],
      );
      return r.rows[0] ? record(r.rows[0]) : null;
    } catch (e) {
      throw exists(e);
    }
  }

  async remove(id: string) {
    if (!isUuid(id)) return false;
    const r = await this.db.query(`DELETE FROM vk_tokens WHERE id = $1`, [id]);
    return (r.rowCount ?? 0) > 0;
  }

  async setCheck(id: string, token: string, c: VkCheck) {
    if (!isUuid(id)) return null;
    // token в условии: пока шла проверка, токен могли заменить — итог старого к новому не относится.
    // Владелец остаётся прежним, если проверка его не дала (ошибка связи не стирает известное имя).
    const r = await this.db.query<Row>(
      `UPDATE vk_tokens SET check_state = $3, check_code = $4, check_error = $5, checked_at = now(),
         vk_user_id = CASE WHEN $3 = 'ok' THEN $6::bigint ELSE vk_user_id END,
         vk_user_name = CASE WHEN $3 = 'ok' THEN $7::text ELSE vk_user_name END
       WHERE id = $1 AND token = $2 RETURNING ${COLS}`,
      [id, token, c.state, c.code, c.error, c.userId, c.userName],
    );
    return r.rows[0] ? record(r.rows[0]) : null;
  }
}
