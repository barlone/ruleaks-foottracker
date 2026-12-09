import { nanoid } from 'nanoid';
import type { LoginRequestStatus } from '../ports.ts';
import { config } from '../config.ts';

// Одноразовые запросы входа (nonce → подтверждение) для dev-входа: их подтверждает auth.devConfirm.
// Настоящий вход идёт по подписанной ссылке из бота (adapters/login-link.ts) и nonce не использует.

interface Confirmed {
  tgId: string;
  /** null — бот имя не сообщил (у существующего пользователя остаётся прежнее). */
  displayName: string | null;
  username: string | null;
}

type Req = { status: 'pending' | 'confirmed' | 'consumed'; expiresAt: number; user?: Confirmed };

/** Чистка просроченных — не чаще этого: иначе каждый запрос входа перебирал бы всю карту. */
const SWEEP_MS = 30_000;
/** Предел числа живых запросов: сверх него вытесняются самые старые (карта хранит порядок вставки). */
const MAX_REQUESTS = 5000;

export class LoginRequestStore {
  private requests = new Map<string, Req>();
  private sweptAt = 0;

  create() {
    this.sweep();
    while (this.requests.size >= MAX_REQUESTS) this.requests.delete(this.requests.keys().next().value!);
    const nonce = nanoid(24);
    const expiresAt = Date.now() + config.loginTtlMs;
    this.requests.set(nonce, { status: 'pending', expiresAt });
    return { nonce, expiresAt: new Date(expiresAt).toISOString() };
  }

  get(nonce: string): LoginRequestStatus {
    const r = this.requests.get(nonce);
    if (!r || r.status === 'consumed' || r.expiresAt < Date.now()) return { status: 'expired' };
    if (r.status === 'pending' || !r.user) return { status: 'pending' };
    return { status: 'confirmed', ...r.user };
  }

  consume(nonce: string) {
    const r = this.requests.get(nonce);
    if (r) r.status = 'consumed';
  }

  confirm(nonce: string, user: Confirmed): boolean {
    const r = this.requests.get(nonce);
    if (!r || r.status !== 'pending' || r.expiresAt < Date.now()) return false;
    r.status = 'confirmed';
    r.user = user;
    return true;
  }

  private sweep() {
    const now = Date.now();
    if (now - this.sweptAt < SWEEP_MS) return;
    this.sweptAt = now;
    for (const [k, r] of this.requests) if (r.expiresAt < now) this.requests.delete(k);
  }
}
