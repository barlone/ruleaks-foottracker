import { isUuid } from '@ft/shared';
import { Conflict, type WgPeer, type WorkerInfo, type WorkerRecord, type WorkerRepo } from '../../ports.ts';
import { iso, json, type Db } from './db.ts';

// Привязанные воркеры dsStalkerWorker (миграция 20261206200000_workers). Отозванные (revoked_at) не выдаются.

interface Row {
  id: string;
  owner_id: string | null;
  name: string;
  capabilities: unknown;
  slots: number;
  version: string | null;
  platform: string | null;
  created_at: Date;
  last_seen_at: Date | null;
  wg_public_key: string | null;
  tunnel_ip: string | null;
}

const COLS = 'id, owner_id, name, capabilities, slots, version, platform, created_at, last_seen_at, wg_public_key, host(tunnel_ip) AS tunnel_ip';

/** Нарушение уникальности адреса или ключа туннеля — понятный отказ, а не ошибка базы. */
function conflict(e: unknown): unknown {
  const err = e as { code?: string; constraint?: string };
  if (err?.code !== '23505') return e;
  if (err.constraint === 'workers_tunnel_ip_key') return new Conflict('TUNNEL_IP');
  if (err.constraint === 'workers_wg_key_idx') return new Conflict('WG_KEY');
  return e;
}

const worker = (r: Row): WorkerRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  name: r.name,
  capabilities: Array.isArray(r.capabilities) ? r.capabilities.filter((c): c is string => typeof c === 'string') : [],
  slots: r.slots,
  version: r.version,
  platform: r.platform,
  createdAt: r.created_at.toISOString(),
  lastSeenAt: iso(r.last_seen_at),
  wgPublicKey: r.wg_public_key,
  tunnelIp: r.tunnel_ip,
});

export class PgWorkers implements WorkerRepo {
  constructor(private db: Db) {}

  async create(w: { id: string; ownerId: string | null; name: string; secretHash: string; createdBy: string; wgPublicKey?: string; tunnelIp?: string }) {
    const r = await this.db.query<Row>(
      `INSERT INTO workers (id, owner_id, name, secret_hash, created_by, wg_public_key, tunnel_ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7::inet) RETURNING ${COLS}`,
      [w.id, w.ownerId, w.name, w.secretHash, w.createdBy, w.wgPublicKey ?? null, w.tunnelIp ?? null],
    ).catch((e: unknown) => { throw conflict(e); });
    return worker(r.rows[0]!);
  }

  async byTunnelIp(ip: string) {
    const r = await this.db.query<Row>(
      `SELECT ${COLS} FROM workers WHERE tunnel_ip = $1::inet AND revoked_at IS NULL`, [ip],
    ).catch(() => ({ rows: [] as Row[] })); // не адрес — такого воркера нет
    return r.rows[0] ? worker(r.rows[0]) : null;
  }

  async wgPeers(revokedWithinMs: number): Promise<WgPeer[]> {
    const r = await this.db.query<{ wg_public_key: string; ip: string }>(
      `SELECT wg_public_key, host(tunnel_ip) AS ip FROM workers
       WHERE wg_public_key IS NOT NULL AND tunnel_ip IS NOT NULL
         AND (revoked_at IS NULL OR revoked_at > now() - $1::int * interval '1 millisecond')
       ORDER BY revoked_at IS NOT NULL, tunnel_ip`,
      [revokedWithinMs],
    );
    // Один ключ — один пир: у отозванного воркера, привязанного заново тем же ключом, пир берётся действующий.
    const seen = new Set<string>();
    return r.rows.filter((p) => !seen.has(p.wg_public_key) && seen.add(p.wg_public_key)).map((p) => ({ publicKey: p.wg_public_key, ip: p.ip }));
  }

  async get(id: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<Row>(`SELECT ${COLS} FROM workers WHERE id = $1 AND revoked_at IS NULL`, [id]);
    return r.rows[0] ? worker(r.rows[0]) : null;
  }

  async auth(id: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<Row & { secret_hash: string }>(`SELECT ${COLS}, secret_hash FROM workers WHERE id = $1 AND revoked_at IS NULL`, [id]);
    return r.rows[0] ? { ...worker(r.rows[0]), secretHash: r.rows[0].secret_hash } : null;
  }

  async seen(id: string, info?: WorkerInfo) {
    if (!info) {
      await this.db.query(`UPDATE workers SET last_seen_at = now() WHERE id = $1 AND revoked_at IS NULL`, [id]);
      return;
    }
    await this.db.query(
      `UPDATE workers SET last_seen_at = now(), capabilities = $2::jsonb, slots = $3, version = $4, platform = $5
       WHERE id = $1 AND revoked_at IS NULL`,
      [id, json(info.capabilities), info.slots, info.version, info.platform],
    );
  }

  async list(ownerId: string, withShared: boolean) {
    if (!isUuid(ownerId)) return [];
    const r = await this.db.query<Row>(
      `SELECT ${COLS} FROM workers
       WHERE revoked_at IS NULL AND (owner_id = $1 OR ($2::boolean AND owner_id IS NULL))
       ORDER BY owner_id IS NULL, created_at`,
      [ownerId, withShared],
    );
    return r.rows.map(worker);
  }

  async revoke(id: string) {
    if (!isUuid(id)) return false;
    const r = await this.db.query(`UPDATE workers SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [id]);
    return (r.rowCount ?? 0) > 0;
  }

  async online(ownerId: string, capability: string, withinMs: number) {
    if (!isUuid(ownerId)) return false;
    const r = await this.db.query(
      `SELECT 1 FROM workers
       WHERE revoked_at IS NULL AND (owner_id = $1 OR owner_id IS NULL)
         AND last_seen_at > now() - $3::int * interval '1 millisecond'
         AND capabilities ? $2::text
       LIMIT 1`,
      [ownerId, capability, withinMs],
    );
    return (r.rowCount ?? 0) > 0;
  }
}
