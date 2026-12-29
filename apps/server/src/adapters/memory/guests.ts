import { randomBytes } from 'node:crypto';
import { newId, type GuestGrant, type GuestKind } from '@ft/shared';
import type { GuestAccess, GuestRepo } from '../../ports.ts';

type Stored = GuestGrant & { kind: GuestKind; objectId: string };

/** Гостевой доступ без базы: живёт до перезапуска сервера. */
export class MemoryGuests implements GuestRepo {
  private grants: Stored[] = [];
  /** «сеанс доступ» → до какого времени. */
  private sessions = new Map<string, number>();

  async list(kind: GuestKind, objectId: string) {
    return this.grants.filter((g) => g.kind === kind && g.objectId === objectId).map(view);
  }

  async grant(g: { kind: GuestKind; objectId: string; tgId: string; code: string; days: number }) {
    const expiresAt = new Date(Date.now() + g.days * 86_400_000).toISOString();
    let x = this.grants.find((o) => o.kind === g.kind && o.objectId === g.objectId && o.tgId === g.tgId);
    if (x) x.expiresAt = expiresAt;
    else {
      x = { id: newId(), kind: g.kind, objectId: g.objectId, tgId: g.tgId, code: g.code, name: null, createdAt: new Date().toISOString(), expiresAt, openedAt: null };
      this.grants.push(x);
    }
    return view(x);
  }

  async revoke(kind: GuestKind, objectId: string, id: string) {
    this.grants = this.grants.filter((g) => !(g.id === id && g.kind === kind && g.objectId === objectId));
  }

  async byCode(code: string, tgId: string) {
    return access(this.live(code, tgId));
  }

  async openSession(sid: string | null, grantId: string, name: string | null, ttlMs: number) {
    const id = sid ?? randomBytes(32).toString('base64url');
    const g = this.grants.find((x) => x.id === grantId);
    if (g && name) g.name = name;
    this.sessions.set(`${id} ${grantId}`, Date.now() + ttlMs);
    return id;
  }

  async bySession(sid: string, code: string) {
    const g = this.live(code);
    return g && (this.sessions.get(`${sid} ${g.id}`) ?? 0) > Date.now() ? access(g) : null;
  }

  async opened(grantId: string) {
    const g = this.grants.find((x) => x.id === grantId);
    if (g) g.openedAt = new Date().toISOString();
  }

  private live(code: string, tgId?: string) {
    return this.grants.find((g) => g.code === code && (tgId === undefined || g.tgId === tgId) && Date.parse(g.expiresAt) > Date.now());
  }
}

const view = ({ kind: _kind, objectId: _objectId, ...g }: Stored): GuestGrant => ({ ...g });
const access = (g: Stored | undefined): GuestAccess | null => (g ? { id: g.id, kind: g.kind, objectId: g.objectId, tgId: g.tgId } : null);
