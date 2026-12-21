import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { WgPeer } from '../ports.ts';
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

// Привязка через WireGuard ([workers] transport = wireguard): вместо кода — одноразовый ключ входа. Его закрытая
// часть уходит пользователю в приглашении, открытая и адрес x.y.255.N — пиром в wgw на те же 10 минут. По адресу,
// с которого пришёл pair, сайт находит привязку: WireGuard пропускает с него только владельца ключа входа.

/** Ключ входа: открытый ключ и адрес-кандидаты в случайном порядке (берётся первый свободный). */
export interface EntryRequest {
  key: string;
  /** Одноразовый код привязки из приглашения; хранится его sha256. */
  code: string;
  candidates: string[];
}

/** Свободного адреса входа нет (254 приглашения разом) — исчерпано. */
export class EntriesExhausted extends Error {}

const hash = (code: string) => createHash('sha256').update(code.toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
/** Хеш кода привязки приглашения: код — случайные байты, сравнивается как есть (hash выше — для кода, набираемого руками). */
const inviteHash = (code: string) => createHash('sha256').update(code).digest('hex');
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class WorkerPairings {
  private map = new Map<string, Pairing & { expires: number }>();

  private sweep() {
    const now = Date.now();
    for (const [k, p] of this.map) if (p.expires <= now) this.map.delete(k);
    for (const [k, p] of this.entriesMap) if (p.expires <= now) this.entriesMap.delete(k);
  }

  private entriesMap = new Map<string, Pairing & { expires: number; key: string; codeHash: string }>();

  private drop(p: Pairing) {
    for (const [k, old] of this.map) if (old.createdBy === p.createdBy && old.ownerId === p.ownerId) this.map.delete(k);
    for (const [ip, old] of this.entriesMap) if (old.createdBy === p.createdBy && old.ownerId === p.ownerId) this.entriesMap.delete(ip);
  }

  /** Новый код вида XXXX-XXXX-XXXX. Прежние код и приглашение того же пользователя для того же вида воркера гасятся. */
  async create(p: Pairing): Promise<{ code: string; expiresAt: string }> {
    this.sweep();
    this.drop(p);
    const code = generateCode();
    const expires = Date.now() + PAIRING_TTL_MS;
    this.map.set(hash(code), { ...p, expires });
    return { code, expiresAt: new Date(expires).toISOString() };
  }

  /** Ключ входа приглашения; прежние код и приглашение того же пользователя для того же вида воркера гасятся. */
  async createEntry(p: Pairing, e: EntryRequest): Promise<{ ip: string; expiresAt: string }> {
    this.sweep();
    this.drop(p);
    const ip = e.candidates.find((c) => !this.entriesMap.has(c));
    if (!ip) throw new EntriesExhausted();
    const expires = Date.now() + PAIRING_TTL_MS;
    this.entriesMap.set(ip, { ...p, expires, key: e.key, codeHash: inviteHash(e.code) });
    return { ip, expiresAt: new Date(expires).toISOString() };
  }

  /** Гасит приглашение по адресу ключа входа; null — нет или истекло. */
  async consumeEntry(ip: string, code: string): Promise<(Pairing & { entryKey: string }) | null> {
    this.sweep();
    const p = this.entriesMap.get(ip);
    if (!p || !sameHash(p.codeHash, inviteHash(code))) return null;
    this.entriesMap.delete(ip);
    return { ownerId: p.ownerId, createdBy: p.createdBy, entryKey: p.key };
  }

  /** Пиры wgw для действующих приглашений. */
  async entries(): Promise<WgPeer[]> {
    this.sweep();
    return [...this.entriesMap].map(([ip, p]) => ({ publicKey: p.key, ip }));
  }

  /** Гасит код и возвращает, кому он выдан; null — кода нет или он истёк. */
  async consume(code: string): Promise<Pairing | null> {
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
         SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, entry_key = NULL, entry_ip = NULL
       RETURNING expires_at`, [p.createdBy, p.ownerId === null, hash(code), PAIRING_TTL_MS]);
    return { code, expiresAt: rows[0]!.expires_at.toISOString() };
  }

  async consume(code: string): Promise<Pairing | null> {
    const { rows } = await this.db.query<{ created_by: string; shared: boolean }>(
      `DELETE FROM worker_pairings WHERE code_hash = $1 AND entry_ip IS NULL AND expires_at > clock_timestamp()
       RETURNING created_by, shared`, [hash(code)]);
    const p = rows[0];
    return p ? { createdBy: p.created_by, ownerId: p.shared ? null : p.created_by } : null;
  }

  async createEntry(p: Pairing, e: EntryRequest): Promise<{ ip: string; expiresAt: string }> {
    // Два приглашения разом могут выбрать один адрес — тогда второе берёт следующий свободный.
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.db.query('DELETE FROM worker_pairings WHERE expires_at <= clock_timestamp()');
      const { rows: used } = await this.db.query<{ ip: string }>(
        `SELECT host(entry_ip) AS ip FROM worker_pairings WHERE entry_ip IS NOT NULL AND NOT (created_by = $1 AND shared = $2)`,
        [p.createdBy, p.ownerId === null]);
      const taken = new Set(used.map((r) => r.ip));
      const ip = e.candidates.find((c) => !taken.has(c));
      if (!ip) throw new EntriesExhausted();
      try {
        const { rows } = await this.db.query<{ expires_at: Date }>(
          `INSERT INTO worker_pairings (created_by, shared, code_hash, expires_at, entry_key, entry_ip)
           VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 millisecond', $5, $6::inet)
           ON CONFLICT (created_by, shared) DO UPDATE
             SET code_hash = excluded.code_hash, expires_at = excluded.expires_at,
                 entry_key = excluded.entry_key, entry_ip = excluded.entry_ip
           RETURNING expires_at`, [p.createdBy, p.ownerId === null, inviteHash(e.code), PAIRING_TTL_MS, e.key, ip]);
        return { ip, expiresAt: rows[0]!.expires_at.toISOString() };
      } catch (err) {
        if ((err as { code?: string }).code !== '23505' || attempt === 2) throw err;
      }
    }
    throw new EntriesExhausted();
  }

  async consumeEntry(ip: string, code: string): Promise<(Pairing & { entryKey: string }) | null> {
    const { rows } = await this.db.query<{ created_by: string; shared: boolean; entry_key: string }>(
      `DELETE FROM worker_pairings WHERE entry_ip = $1::inet AND code_hash = $2 AND expires_at > clock_timestamp()
       RETURNING created_by, shared, entry_key`, [ip, inviteHash(code)]).catch(() => ({ rows: [] }));
    const p = rows[0];
    return p ? { createdBy: p.created_by, ownerId: p.shared ? null : p.created_by, entryKey: p.entry_key } : null;
  }

  async entries(): Promise<WgPeer[]> {
    const { rows } = await this.db.query<{ entry_key: string; ip: string }>(
      `SELECT entry_key, host(entry_ip) AS ip FROM worker_pairings WHERE entry_ip IS NOT NULL AND expires_at > clock_timestamp()`);
    return rows.map((r) => ({ publicKey: r.entry_key, ip: r.ip }));
  }
}
