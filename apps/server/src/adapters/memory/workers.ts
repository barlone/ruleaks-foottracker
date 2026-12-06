import type { WorkerInfo, WorkerRecord, WorkerRepo } from '../../ports.ts';

// Привязанные воркеры в памяти — без [project-db]: привязки живут до перезапуска сервера.

interface Stored extends WorkerRecord {
  secretHash: string;
}

const clone = <T,>(v: T): T => structuredClone(v);

function out({ secretHash: _hash, ...w }: Stored): WorkerRecord {
  return clone(w);
}

export class MemoryWorkers implements WorkerRepo {
  private map = new Map<string, Stored>();

  async create(w: { id: string; ownerId: string | null; name: string; secretHash: string; createdBy: string }) {
    const s: Stored = {
      id: w.id, ownerId: w.ownerId, name: w.name, secretHash: w.secretHash,
      capabilities: [], slots: 1, version: null, platform: null,
      createdAt: new Date().toISOString(), lastSeenAt: null,
    };
    this.map.set(s.id, s);
    return out(s);
  }

  async get(id: string) {
    const w = this.map.get(id);
    return w ? out(w) : null;
  }

  async auth(id: string) {
    const w = this.map.get(id);
    return w ? clone(w) : null;
  }

  async seen(id: string, info?: WorkerInfo) {
    const w = this.map.get(id);
    if (!w) return;
    w.lastSeenAt = new Date().toISOString();
    if (info) Object.assign(w, clone(info));
  }

  async list(ownerId: string, withShared: boolean) {
    return [...this.map.values()]
      .filter((w) => w.ownerId === ownerId || (withShared && w.ownerId === null))
      .sort((a, b) => Number(a.ownerId === null) - Number(b.ownerId === null) || a.createdAt.localeCompare(b.createdAt))
      .map(out);
  }

  async revoke(id: string) {
    return this.map.delete(id);
  }

  async online(ownerId: string, capability: string, withinMs: number) {
    const since = Date.now() - withinMs;
    return [...this.map.values()].some(
      (w) => (w.ownerId === ownerId || w.ownerId === null) && w.lastSeenAt !== null && Date.parse(w.lastSeenAt) > since && w.capabilities.includes(capability),
    );
  }
}
