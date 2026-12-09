import { Conflict, type VkTokenPatch, type VkTokenRecord, type VkTokenRepo } from '../../ports.ts';
import type { VkCheck } from '../../vk/check.ts';

/** Токены API VK в памяти (без [project-db]): теряются при перезапуске сервера. */
export class MemoryVkTokens implements VkTokenRepo {
  private map = new Map<string, VkTokenRecord>();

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

  async create(t: { id: string; token: string; note: string; enabled: boolean }) {
    if (this.taken(t.token)) throw new Conflict('VK_TOKEN_EXISTS');
    const now = new Date().toISOString();
    const rec: VkTokenRecord = {
      ...t, checkState: null, checkCode: null, checkError: null, checkedAt: null, vkUserId: null, vkUserName: null,
      createdAt: now, updatedAt: now,
    };
    this.map.set(rec.id, rec);
    return { ...rec };
  }

  async update(id: string, patch: VkTokenPatch) {
    const t = this.map.get(id);
    if (!t) return null;
    if (patch.token !== undefined && patch.token !== t.token) {
      if (this.taken(patch.token, id)) throw new Conflict('VK_TOKEN_EXISTS');
      Object.assign(t, { token: patch.token, checkState: null, checkCode: null, checkError: null, checkedAt: null, vkUserId: null, vkUserName: null });
    }
    if (patch.note !== undefined) t.note = patch.note;
    if (patch.enabled !== undefined) t.enabled = patch.enabled;
    t.updatedAt = new Date().toISOString();
    return { ...t };
  }

  async remove(id: string) {
    return this.map.delete(id);
  }

  async setCheck(id: string, token: string, c: VkCheck) {
    const t = this.map.get(id);
    if (!t || t.token !== token) return null;
    Object.assign(t, { checkState: c.state, checkCode: c.code, checkError: c.error, checkedAt: new Date().toISOString() });
    if (c.state === 'ok') Object.assign(t, { vkUserId: c.userId, vkUserName: c.userName });
    return { ...t };
  }
}
