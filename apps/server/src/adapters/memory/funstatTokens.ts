import { Conflict, type FunstatTokenCreate, type FunstatTokenPatch, type FunstatTokenRecord, type FunstatTokenRepo } from '../../ports.ts';
import type { FunstatCheck } from '../../funstat/request.ts';

/** JWT токены API FunStat в памяти (без [project-db]): теряются при перезапуске сервера. */
export class MemoryFunstatTokens implements FunstatTokenRepo {
  private map = new Map<string, FunstatTokenRecord>();

  private taken(token: string, exceptId?: string) {
    return [...this.map.values()].some((t) => t.token === token && t.id !== exceptId);
  }

  async list() {
    return [...this.map.values()].map((t) => ({ ...t }));
  }

  async get(id: string) {
    const t = this.map.get(id);
    return t ? { ...t } : null;
  }

  async create(t: FunstatTokenCreate) {
    if (this.taken(t.token)) throw new Conflict('FUNSTAT_TOKEN_EXISTS');
    const now = new Date().toISOString();
    const rec: FunstatTokenRecord = { ...t, checkState: null, checkCode: null, checkError: null, checkedAt: null, createdAt: now, updatedAt: now };
    this.map.set(rec.id, rec);
    return { ...rec };
  }

  async update(id: string, patch: FunstatTokenPatch) {
    const t = this.map.get(id);
    if (!t) return null;
    if (patch.token !== undefined && patch.token !== t.token) {
      if (this.taken(patch.token, id)) throw new Conflict('FUNSTAT_TOKEN_EXISTS');
      Object.assign(t, { token: patch.token, checkState: null, checkCode: null, checkError: null, checkedAt: null });
    }
    if (patch.note !== undefined) t.note = patch.note;
    if (patch.enabled !== undefined) t.enabled = patch.enabled;
    if (patch.rateLimit !== undefined) t.rateLimit = patch.rateLimit;
    if (patch.expiresOn !== undefined) t.expiresOn = patch.expiresOn;
    t.updatedAt = new Date().toISOString();
    return { ...t };
  }

  async remove(id: string) {
    return this.map.delete(id);
  }

  async setCheck(id: string, token: string, c: FunstatCheck) {
    const t = this.map.get(id);
    if (!t || t.token !== token) return null;
    Object.assign(t, { checkState: c.state, checkCode: c.code, checkError: c.error, checkedAt: new Date().toISOString() });
    return { ...t };
  }
}
