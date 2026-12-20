import { Conflict, type WgPeer, type WorkerInfo, type WorkerRecord, type WorkerRepo } from '../../ports.ts';

// Привязанные воркеры в памяти — без [project-db]: привязки живут до перезапуска сервера.

interface Stored extends WorkerRecord {
  secretHash: string;
  revokedAt: number | null;
}

const clone = <T,>(v: T): T => structuredClone(v);

function out({ secretHash: _hash, revokedAt: _revoked, ...w }: Stored): WorkerRecord {
  return clone(w);
}

export class MemoryWorkers implements WorkerRepo {
  private map = new Map<string, Stored>();

  async create(w: { id: string; ownerId: string | null; name: string; secretHash: string; createdBy: string; wgPublicKey?: string; tunnelIp?: string }) {
    const all = [...this.map.values()];
    if (w.tunnelIp && all.some((o) => o.tunnelIp === w.tunnelIp)) throw new Conflict('TUNNEL_IP');
    if (w.wgPublicKey && all.some((o) => o.revokedAt === null && o.wgPublicKey === w.wgPublicKey)) throw new Conflict('WG_KEY');
    const s: Stored = {
      id: w.id, ownerId: w.ownerId, name: w.name, secretHash: w.secretHash,
      capabilities: [], slots: 1, version: null, platform: null,
      createdAt: new Date().toISOString(), lastSeenAt: null,
      wgPublicKey: w.wgPublicKey ?? null, tunnelIp: w.tunnelIp ?? null, revokedAt: null,
    };
    this.map.set(s.id, s);
    return out(s);
  }

  private active(id: string) {
    const w = this.map.get(id);
    return w && w.revokedAt === null ? w : undefined;
  }

  async get(id: string) {
    const w = this.active(id);
    return w ? out(w) : null;
  }

  async byTunnelIp(ip: string) {
    const w = [...this.map.values()].find((o) => o.revokedAt === null && o.tunnelIp === ip);
    return w ? out(w) : null;
  }

  async wgPeers(revokedWithinMs: number): Promise<WgPeer[]> {
    const since = Date.now() - revokedWithinMs;
    const seen = new Set<string>();
    return [...this.map.values()]
      .filter((w) => w.wgPublicKey && w.tunnelIp && (w.revokedAt === null || w.revokedAt > since))
      .sort((a, b) => Number(a.revokedAt !== null) - Number(b.revokedAt !== null))
      .filter((w) => !seen.has(w.wgPublicKey!) && seen.add(w.wgPublicKey!))
      .map((w) => ({ publicKey: w.wgPublicKey!, ip: w.tunnelIp! }));
  }

  async auth(id: string) {
    const w = this.active(id);
    if (!w) return null;
    const { revokedAt: _revoked, ...rest } = clone(w);
    return rest;
  }

  async seen(id: string, info?: WorkerInfo) {
    const w = this.active(id);
    if (!w) return;
    w.lastSeenAt = new Date().toISOString();
    if (info) Object.assign(w, clone(info));
  }

  async list(ownerId: string, withShared: boolean) {
    return [...this.map.values()]
      .filter((w) => w.revokedAt === null && (w.ownerId === ownerId || (withShared && w.ownerId === null)))
      .sort((a, b) => Number(a.ownerId === null) - Number(b.ownerId === null) || a.createdAt.localeCompare(b.createdAt))
      .map(out);
  }

  async revoke(id: string) {
    const w = this.active(id);
    if (!w) return false;
    w.revokedAt = Date.now();
    return true;
  }

  async online(ownerId: string, capability: string, withinMs: number) {
    const since = Date.now() - withinMs;
    return [...this.map.values()].some(
      (w) => w.revokedAt === null && (w.ownerId === ownerId || w.ownerId === null) && w.lastSeenAt !== null && Date.parse(w.lastSeenAt) > since && w.capabilities.includes(capability),
    );
  }
}
