import { createHash, randomBytes } from 'node:crypto';

// Одноразовые коды привязки воркеров — в памяти сервера (как запросы dev-входа): код живёт десять минут, после
// перезапуска сервера его запрашивают заново. Хранится только хэш кода.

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
    const bytes = randomBytes(12);
    const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]!);
    const code = `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8).join('')}`;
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

export const workerPairings = new WorkerPairings();
