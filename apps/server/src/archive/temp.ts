import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rm, rmdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { isUuid } from '@ft/shared';

const HEARTBEAT_MS = 60_000;
const LEASE_MS = 5 * HEARTBEAT_MS;
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

/** Один уникальный каталог на запуск. Аренда — mtime каталога, обновляемое даже при долгой записи. */
export class TempFiles {
  readonly owner = randomUUID();
  private timer?: NodeJS.Timeout;
  /** Файлы, которые пишутся сейчас: свой каталог живёт, пока жив процесс, и о брошенной загрузке не говорит. */
  private active = new Set<string>();

  constructor(private root: string) {}

  private path(owner: string) {
    if (!isUuid(owner)) throw new Error('Invalid temp owner');
    return join(this.root, owner);
  }

  async start() {
    await mkdir(this.root, { recursive: true });
    const path = this.path(this.owner);
    await mkdir(path, { mode: 0o700 });
    this.timer = setInterval(() => {
      const now = new Date();
      void utimes(path, now, now).catch(e => console.warn('storage heartbeat', e));
    }, HEARTBEAT_MS).unref();
  }

  stop() { clearInterval(this.timer); }

  begin(ids: readonly string[]) { for (const id of ids) this.active.add(id); }
  end(ids: readonly string[]) { for (const id of ids) this.active.delete(id); }

  part(id: string, owner: string | null = this.owner) {
    if (!isUuid(id)) throw new Error('Invalid temp file');
    return join(owner ? this.path(owner) : this.root, id + '.part');
  }

  async expired(owner: string | null | undefined) {
    if (!owner) return true; // Старый формат до появления каталогов процесса.
    if (owner === this.owner) return false;
    try {
      const s = await lstat(this.path(owner));
      return s.isDirectory() && s.mtimeMs < Date.now() - LEASE_MS;
    } catch (e) {
      if (missing(e)) return true;
      throw e;
    }
  }

  async abandoned(id: string, owner: string | null | undefined, before: Date) {
    if (owner === this.owner) return !this.active.has(id);
    if (!await this.expired(owner)) return false;
    try {
      const part = await lstat(this.part(id, owner ?? null));
      return part.isFile() && part.mtimeMs < before.getTime();
    } catch (e) {
      if (missing(e)) return true;
      throw e;
    }
  }

  /** Только известные имена файлов. Не следуем по ссылкам и не удаляем каталоги рекурсивно. */
  async sweep(before: Date) {
    const removeOld = async (path: string) => {
      const s = await lstat(path);
      if (s.isFile() && s.mtimeMs < before.getTime()) await rm(path);
    };
    const part = (name: string) => name.endsWith('.part') && isUuid(name.slice(0, -5));
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      try {
        const name = entry.name;
        if (entry.isFile() && part(name)) await removeOld(join(this.root, name));
        if (!entry.isDirectory() || !isUuid(name) || !await this.expired(name)) continue;
        const path = this.path(name);
        if ((await lstat(path)).mtimeMs >= before.getTime()) continue;
        for (const file of await readdir(path)) if (part(file)) await removeOld(join(path, file));
        await rmdir(path);
      } catch (e) {
        if (!missing(e) && (e as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw e;
      }
    }
  }
}
