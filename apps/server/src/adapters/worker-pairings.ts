import { createHash, randomBytes } from 'node:crypto';

import type { Q } from './postgres/db.ts';

/** Сколько живёт код привязки. */
export const PAIRING_TTL_MS = 10 * 60_000;
/** Алфавит кода — без похожих знаков (0/O, 1/I/L). 12 знаков — 59 бит. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export interface Pairing {
  /** Чьим станет воркер; null — общим. */
  ownerId: string | null;
  createdBy: string;
}

const hash = (code: string) => createHash('sha256').update(code.toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');

export class WorkerPairings {
  private map = new Map<string, Pairing & { expires: number }>();

  private sweep() {
    const now = Date.now();
    for (const [k, p] of this.map) if (p.expires <= now) this.map.delete(k);
  }

  /** Новый код вида XXXX-XXXX-XXXX. Прежние коды того же пользователя для того же вида воркера гасятся. */
  create(p: Pairing): { code: string; expiresAt: string } {
    this.sweep();
    for (const [k, old] of this.map) if (old.createdBy === p.createdBy && old.ownerId === p.ownerId) this.map.delete(k);
    const code = generateCode();
    const expires = Date.now() + PAIRING_TTL_MS;
    this.map.set(hash(code), { ...p, expires });
    return { code, expiresAt: new Date(expires).toISOString() };
  }

  /** Гасит код и возвращает, кому он выдан; null — кода нет или он истёк. */
  consume(code: string): Pairing | null {
    this.sweep();
    const key = hash(code);
    const p = this.map.get(key);
    if (!p) return null;
    this.map.delete(key);
    return { ownerId: p.ownerId, createdBy: p.createdBy };
  }
}

function generateCode() {
  const chars = [...randomBytes(12)].map(b => ALPHABET[b % ALPHABET.length]!);
  return [0, 4, 8].map(n => chars.slice(n, n + 4).join('')).join('-');
}

export class PgWorkerPairings {
  constructor(private db: Q) {}

  async create(p: Pairing) {
    const code = generateCode();
    const { rows } = await this.db.query<{ expires_at: Date }>(
      `INSERT INTO worker_pairings (created_by, shared, code_hash, expires_at)
       VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 millisecond')
       ON CONFLICT (created_by, shared) DO UPDATE
         SET code_hash = excluded.code_hash, expires_at = excluded.expires_at
       RETURNING expires_at`, [p.createdBy, p.ownerId === null, hash(code), PAIRING_TTL_MS]);
    return { code, expiresAt: rows[0]!.expires_at.toISOString() };
  }

  async consume(code: string): Promise<Pairing | null> {
    const { rows } = await this.db.query<{ created_by: string; shared: boolean }>(
      `DELETE FROM worker_pairings WHERE code_hash = $1 AND expires_at > clock_timestamp()
       RETURNING created_by, shared`, [hash(code)]);
    const p = rows[0];
    return p ? { createdBy: p.created_by, ownerId: p.shared ? null : p.created_by } : null;
  }
}
