import type { ArchiveStoreSettings, ArchiveStoreUserRow } from '@ft/shared';
import { Conflict, StoreRefused, type ArchiveStoreRepo, type StoredArchiveFile } from '../../ports.ts';
import type { MemoryUsers } from './store.ts';

/** Учёт хранилища архивов в памяти (без [project-db]): теряется при перезапуске, файлы на диске остаются сиротами. */
export class MemoryArchiveStore implements ArchiveStoreRepo {
  private cfg: ArchiveStoreSettings = { defaultQuota: 0, totalLimit: 0, minFree: 1024 ** 3 };
  private quotas = new Map<string, number>();
  private deleting = new Set<string>();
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

  async reserve(files: Array<Omit<StoredArchiveFile, 'state' | 'createdAt'>>, diskFree?: () => Promise<number>) {
    const owner = files[0]?.ownerId;
    if (!owner) return;
    const need = files.reduce((n, f) => n + f.size, 0);
    const free = diskFree ? await diskFree() : Infinity;
    // После измерения нет await до вставки резерва.
    const quota = this.quotas.get(owner) ?? this.cfg.defaultQuota;
    const all = [...this.files.values()];
    const used = this.of(owner).reduce((n, f) => n + f.size, 0);
    const pending = all.reduce((n, f) => n + (f.state === 'reserved' ? f.size : 0), 0);
    if (free < this.cfg.minFree + need + pending) throw new StoreRefused('FULL');
    if (quota <= 0) throw new StoreRefused('DENIED');
    if (used + need > quota) throw new StoreRefused('QUOTA');
    if (this.cfg.totalLimit > 0 && all.reduce((n, f) => n + f.size, 0) + need > this.cfg.totalLimit) throw new StoreRefused('FULL');
    const createdAt = new Date().toISOString();
    for (const f of files) this.files.set(f.id, { ...f, state: 'reserved', createdAt });
  }

  async describeMedia(id: string, file: Pick<StoredArchiveFile, 'format' | 'mime' | 'sha256'>) {
    const row = this.files.get(id);
    if (!row || row.state !== 'reserved' || this.deleting.has(id)) throw new Conflict('MEDIA_FILE_GONE');
    row.format = file.format;
    row.mime = file.mime;
    row.sha256 = file.sha256;
  }

  async commit(ids: string[]) {
    if (ids.some(id => this.files.get(id)?.state !== 'reserved' || this.deleting.has(id))) throw new Conflict('MEDIA_FILE_GONE');
    for (const id of ids) {
      const f = this.files.get(id);
      if (f) f.state = 'stored';
    }
  }

  async get(id: string) {
    const f = this.files.get(id);
    return f && !this.deleting.has(id) ? { ...f } : null;
  }

  async remove(ids: string[]) {
    const gone: StoredArchiveFile[] = [];
    for (const id of ids) {
      const f = this.files.get(id);
      this.deleting.delete(id);
      if (f && this.files.delete(id)) gone.push(f);
    }
    return gone;
  }

  async attach(id: string, itemId: string, dossierId: string) {
    const f = this.files.get(id);
    if (!f || f.dossierId !== dossierId || f.kind !== 'media' || f.state !== 'stored' || f.itemId !== null || this.deleting.has(id)) {
      throw new Conflict('MEDIA_FILE_GONE');
    }
    f.itemId = itemId;
  }

  async adopt(id: string, ownerId: string, itemId: string, dossierId: string) {
    const f = this.files.get(id);
    if (!f || f.ownerId !== ownerId || f.kind !== 'media' || f.state !== 'stored' || f.itemId !== null || this.deleting.has(id)) {
      throw new Conflict('MEDIA_FILE_GONE');
    }
    f.dossierId = dossierId;
    f.itemId = itemId;
  }

  async markDeleting(ids: string[], before?: Date, reserved = false) {
    const gone: StoredArchiveFile[] = [];
    for (const id of ids) {
      const f = this.files.get(id);
      if (!f) continue;
      if (before && (f.createdAt >= before.toISOString() || (reserved
        ? f.state !== 'reserved'
        : f.state !== 'stored' || f.kind !== 'media' || f.itemId !== null))) continue;
      this.deleting.add(id);
      gone.push({ ...f });
    }
    return gone;
  }

  async pendingDeletes() {
    return [...this.files.values()].filter((f) => this.deleting.has(f.id));
  }

  async unattached(before: Date) {
    return [...this.files.values()].filter((f) => f.state === 'stored' && f.kind === 'media' && f.itemId === null && f.createdAt < before.toISOString()).map((f) => ({ ...f }));
  }

  /** Учёт живёт не дольше процесса, а записи пропадают только с его падением — таких файлов здесь не бывает. */
  async dropOrphanArchives() {
    return [];
  }

  async byDossier(dossierId: string, itemId?: string) {
    return [...this.files.values()].filter((f) => f.dossierId === dossierId && (itemId === undefined || f.itemId === itemId)).map((f) => ({ ...f }));
  }

  async stale(before: Date) {
    return [...this.files.values()].filter((f) => f.state === 'reserved' && f.createdAt < before.toISOString()).map((f) => ({ ...f }));
  }
}
