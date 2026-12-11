import type { ArchiveStoreSettings, ArchiveStoreUserRow } from '@ft/shared';
import { StoreRefused, type ArchiveStoreRepo, type StoredArchiveFile } from '../../ports.ts';
import type { MemoryUsers } from './store.ts';

/** Учёт хранилища архивов в памяти (без [project-db]): теряется при перезапуске, файлы на диске остаются сиротами. */
export class MemoryArchiveStore implements ArchiveStoreRepo {
  private cfg: ArchiveStoreSettings = { defaultQuota: 0, totalLimit: 0, minFree: 1024 ** 3 };
  private quotas = new Map<string, number>();
  private files = new Map<string, StoredArchiveFile>();

  constructor(private userList: MemoryUsers) {}

  private of(userId: string) {
    return [...this.files.values()].filter((f) => f.ownerId === userId);
  }

  async settings() {
    return { ...this.cfg };
  }

  async setSettings(s: ArchiveStoreSettings) {
    this.cfg = { ...s };
    return { ...this.cfg };
  }

  async usage(userId: string) {
    const mine = this.of(userId);
    return { quota: this.quotas.get(userId) ?? this.cfg.defaultQuota, used: mine.reduce((n, f) => n + f.size, 0), files: mine.length };
  }

  async total() {
    const all = [...this.files.values()];
    return { used: all.reduce((n, f) => n + f.size, 0), files: all.length };
  }

  async setQuota(userIds: string[], bytes: number | null) {
    for (const id of userIds) {
      if (bytes === null) this.quotas.delete(id);
      else this.quotas.set(id, bytes);
    }
    return userIds.length;
  }

  async users(): Promise<ArchiveStoreUserRow[]> {
    return this.userList.all().map((u) => {
      const mine = this.of(u.id);
      return {
        userId: u.id, tgId: u.tgId, displayName: u.displayName, username: u.username,
        quota: this.quotas.get(u.id) ?? null,
        used: mine.reduce((n, f) => n + f.size, 0),
        files: mine.length,
        lastAt: mine.map((f) => f.createdAt).sort().at(-1) ?? null,
      };
    });
  }

  async reserve(files: Array<Omit<StoredArchiveFile, 'state' | 'createdAt'>>) {
    const owner = files[0]?.ownerId;
    if (!owner) return;
    const need = files.reduce((n, f) => n + f.size, 0);
    const { quota, used } = await this.usage(owner);
    if (quota <= 0) throw new StoreRefused('DENIED');
    if (used + need > quota) throw new StoreRefused('QUOTA');
    if (this.cfg.totalLimit > 0 && (await this.total()).used + need > this.cfg.totalLimit) throw new StoreRefused('FULL');
    const createdAt = new Date().toISOString();
    for (const f of files) this.files.set(f.id, { ...f, state: 'reserved', createdAt });
  }

  async commit(ids: string[]) {
    for (const id of ids) {
      const f = this.files.get(id);
      if (f) f.state = 'stored';
    }
  }

  async get(id: string) {
    const f = this.files.get(id);
    return f ? { ...f } : null;
  }

  async remove(ids: string[]) {
    const gone: StoredArchiveFile[] = [];
    for (const id of ids) {
      const f = this.files.get(id);
      if (f && this.files.delete(id)) gone.push(f);
    }
    return gone;
  }

  async attach(id: string, itemId: string) {
    const f = this.files.get(id);
    if (f) f.itemId = itemId;
  }

  async unattached(before: Date) {
    return [...this.files.values()].filter((f) => f.kind === 'media' && f.itemId === null && f.createdAt < before.toISOString()).map((f) => ({ ...f }));
  }

  async byDossier(dossierId: string, itemId?: string) {
    return [...this.files.values()].filter((f) => f.dossierId === dossierId && (itemId === undefined || f.itemId === itemId)).map((f) => ({ ...f }));
  }

  async stale(before: Date) {
    return [...this.files.values()].filter((f) => f.state === 'reserved' && f.createdAt < before.toISOString()).map((f) => ({ ...f }));
  }
}
