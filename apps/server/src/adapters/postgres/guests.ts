import { createHash, randomBytes } from 'node:crypto';
import { isUuid, type GuestGrant, type GuestKind } from '@ft/shared';
import type { GuestAccess, GuestRepo } from '../../ports.ts';
import { iso, mustUuid, tx, type Db } from './db.ts';

// Гостевой доступ (миграция 20261229120000_guest-access). В cookie гостя — случайная строка, в базе — её sha256.

interface Row { id: string; tg_id: string; code: string; guest_name: string | null; created_at: Date; expires_at: Date; opened_at: Date | null }
interface AccessRow { id: string; kind: GuestKind; object_id: string; tg_id: string }

const COLUMN: Record<GuestKind, string> = { dossier: 'dossier_id', investigation: 'investigation_id', list: 'list_id' };
const COLS = 'id, tg_id::text, code, guest_name, created_at, expires_at, opened_at';
const ACCESS = `g.id, g.tg_id::text, coalesce(g.dossier_id, g.investigation_id, g.list_id) AS object_id,
  CASE WHEN g.dossier_id IS NOT NULL THEN 'dossier' WHEN g.investigation_id IS NOT NULL THEN 'investigation' ELSE 'list' END AS kind`;

const hash = (sid: string) => createHash('sha256').update(sid).digest();
const grant = (r: Row): GuestGrant => ({
  id: r.id, tgId: r.tg_id, code: r.code, name: r.guest_name,
  createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(), openedAt: iso(r.opened_at),
});
const access = (r: AccessRow | undefined): GuestAccess | null => (r ? { id: r.id, kind: r.kind, objectId: r.object_id, tgId: r.tg_id } : null);

export class PgGuests implements GuestRepo {
  constructor(private db: Db) {}

  async list(kind: GuestKind, objectId: string) {
    if (!isUuid(objectId)) return [];
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM guest_grants WHERE ${COLUMN[kind]} = $1 ORDER BY created_at, id`, [objectId]);
    return r.rows.map(grant);
  }

  async grant(g: { kind: GuestKind; objectId: string; tgId: string; code: string; days: number }, actorId: string) {
    const col = COLUMN[g.kind];
    // Тому же человеку — тот же код: ссылка, которая у него уже есть, снова работает.
    const r = await this.db.query<Row>(
      `INSERT INTO guest_grants (${col}, tg_id, code, created_by, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))
       ON CONFLICT (${col}, tg_id) DO UPDATE SET expires_at = excluded.expires_at RETURNING ${COLS}`,
      [mustUuid(g.objectId), g.tgId, g.code, actorId, g.days],
    );
    return grant(r.rows[0]!);
  }

  async revoke(kind: GuestKind, objectId: string, id: string) {
    if (!isUuid(objectId) || !isUuid(id)) return;
    await this.db.query(`DELETE FROM guest_grants WHERE id = $2 AND ${COLUMN[kind]} = $1`, [objectId, id]);
  }

  async byCode(code: string, tgId: string) {
    const r = await this.db.query<AccessRow>(`SELECT ${ACCESS} FROM guest_grants g WHERE g.code = $1 AND g.tg_id = $2 AND g.expires_at > now()`, [code, tgId]);
    return access(r.rows[0]);
  }

  async openSession(sid: string | null, grantId: string, name: string | null, ttlMs: number) {
    const id = sid ?? randomBytes(32).toString('base64url');
    await tx(this.db, async (c) => {
      await c.query('DELETE FROM guest_sessions WHERE expires_at <= now()');
      await c.query('UPDATE guest_grants SET guest_name = coalesce($2, guest_name) WHERE id = $1', [grantId, name]);
      await c.query(
        `INSERT INTO guest_sessions (id_hash, grant_id, expires_at) VALUES ($1, $2, now() + $3::float8 * interval '1 millisecond')
         ON CONFLICT (id_hash, grant_id) DO UPDATE SET expires_at = excluded.expires_at`,
        [hash(id), grantId, ttlMs],
      );
    });
    return id;
  }

  async bySession(sid: string, code: string) {
    const r = await this.db.query<AccessRow>(
      `SELECT ${ACCESS} FROM guest_sessions s JOIN guest_grants g ON g.id = s.grant_id
       WHERE s.id_hash = $1 AND g.code = $2 AND s.expires_at > now() AND g.expires_at > now()`,
      [hash(sid), code],
    );
    return access(r.rows[0]);
  }

  async opened(grantId: string) {
    await this.db.query('UPDATE guest_grants SET opened_at = now() WHERE id = $1', [grantId]);
  }
}
