import { isUuid, type ArchiveStoreSettings, type ArchiveStoreUserRow } from '@ft/shared';
import { Conflict, StoreRefused, type ArchiveStoreRepo, type StoredArchiveFile } from '../../ports.ts';
import { iso, tx, type Db, type Q } from './db.ts';

// Учёт хранилища файлов пользователей на сервере (миграции 20261211120000_archive-store, 20261212120000_user-store-media):
// файлы архивов страниц и медиафайлы досье, квоты, общие настройки.
// bigint приходит строкой — размеры далеко в пределах Number.

interface FileRow {
  temp_owner: string | null;
  id: string;
  owner_id: string;
  kind: 'archive' | 'media';
  dossier_id: string;
  item_id: string | null;
  archive_id: string | null;
  format: string;
  mime: string | null;
  size: string;
  sha256: string;
  state: 'reserved' | 'stored';
  created_at: Date;
}

const COLS = 'temp_owner, id, owner_id, kind, dossier_id, item_id, archive_id, format, mime, size, sha256, state, created_at';

const file = (r: FileRow): StoredArchiveFile => ({
  tempOwner: r.temp_owner, id: r.id, ownerId: r.owner_id, kind: r.kind, dossierId: r.dossier_id, itemId: r.item_id, archiveId: r.archive_id, format: r.format, mime: r.mime,
  size: Number(r.size), sha256: r.sha256, state: r.state, createdAt: r.created_at.toISOString(),
});

interface SettingsRow {
  default_quota_bytes: string;
  total_limit_bytes: string;
  min_free_bytes: string;
}

const settings = (r: SettingsRow): ArchiveStoreSettings => ({
  defaultQuota: Number(r.default_quota_bytes), totalLimit: Number(r.total_limit_bytes), minFree: Number(r.min_free_bytes),
});

const SETTINGS = 'SELECT default_quota_bytes, total_limit_bytes, min_free_bytes FROM archive_store_settings';

/** Квота пользователя и занятое им место — одним запросом (и внутри транзакции reserve). */
async function usageOf(q: Q, userId: string) {
  const r = await q.query<{ quota: string; used: string; files: string }>(
    `SELECT coalesce((SELECT quota_bytes FROM archive_store_quotas WHERE user_id = $1),
                     (SELECT default_quota_bytes FROM archive_store_settings)) AS quota,
            coalesce(sum(size), 0) AS used, count(*) AS files
       FROM archive_store_files WHERE owner_id = $1`,
    [userId],
  );
  const row = r.rows[0]!;
  return { quota: Number(row.quota), used: Number(row.used), files: Number(row.files) };
}

export class PgArchiveStore implements ArchiveStoreRepo {
  constructor(private db: Db) {}

  async settings() {
    return settings((await this.db.query<SettingsRow>(SETTINGS)).rows[0]!);
  }

  async setSettings(s: ArchiveStoreSettings, actorId: string) {
    const r = await this.db.query<SettingsRow>(
      `UPDATE archive_store_settings SET default_quota_bytes = $1, total_limit_bytes = $2, min_free_bytes = $3, updated_by = $4, updated_at = now()
       RETURNING default_quota_bytes, total_limit_bytes, min_free_bytes`,
      [s.defaultQuota, s.totalLimit, s.minFree, isUuid(actorId) ? actorId : null],
    );
    return settings(r.rows[0]!);
  }

  async usage(userId: string) {
    if (!isUuid(userId)) return { quota: 0, used: 0, files: 0 };
    return usageOf(this.db, userId);
  }

  async total() {
    const r = await this.db.query<{ used: string; files: string }>(`SELECT coalesce(sum(size), 0) AS used, count(*) AS files FROM archive_store_files`);
    return { used: Number(r.rows[0]!.used), files: Number(r.rows[0]!.files) };
  }

  async setQuota(userIds: string[], bytes: number | null, actorId: string) {
    const ids = userIds.filter(isUuid);
    if (!ids.length) return 0;
    if (bytes === null) {
      const r = await this.db.query(`DELETE FROM archive_store_quotas WHERE user_id = ANY($1::uuid[])`, [ids]);
      return r.rowCount ?? 0;
    }
    const r = await this.db.query(
      `INSERT INTO archive_store_quotas (user_id, quota_bytes, set_by)
       SELECT id, $2, $3 FROM users WHERE id = ANY($1::uuid[])
       ON CONFLICT (user_id) DO UPDATE SET quota_bytes = excluded.quota_bytes, set_by = excluded.set_by, set_at = now()`,
      [ids, bytes, isUuid(actorId) ? actorId : null],
    );
    return r.rowCount ?? 0;
  }

  async users(): Promise<ArchiveStoreUserRow[]> {
    const r = await this.db.query<{
      id: string; tg_id: string; display_name: string; username: string | null; quota: string | null; used: string; files: string; last_at: Date | null;
    }>(
      `SELECT u.id, u.tg_id::text AS tg_id, u.display_name, u.username, q.quota_bytes AS quota,
              coalesce(f.used, 0) AS used, coalesce(f.files, 0) AS files, f.last_at
         FROM users u
         LEFT JOIN archive_store_quotas q ON q.user_id = u.id
         LEFT JOIN (SELECT owner_id, sum(size) AS used, count(*) AS files, max(created_at) AS last_at
                      FROM archive_store_files GROUP BY owner_id) f ON f.owner_id = u.id
        ORDER BY coalesce(f.used, 0) DESC, u.display_name, u.id`,
    );
    return r.rows.map((x) => ({
      userId: x.id, tgId: x.tg_id, displayName: x.display_name, username: x.username,
      quota: x.quota === null ? null : Number(x.quota), used: Number(x.used), files: Number(x.files), lastAt: iso(x.last_at),
    }));
  }

  async reserve(files: Array<Omit<StoredArchiveFile, 'state' | 'createdAt'>>, diskFree?: () => Promise<number>) {
    const owner = files[0]?.ownerId;
    if (!owner) return;
    const need = files.reduce((n, f) => n + f.size, 0);
    await tx(this.db, async (c) => {
      // Одна блокировка на всё хранилище: считается и квота владельца, и общий предел.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('archive_store'))`);
      const { quota, used } = await usageOf(c, owner);
      if (quota <= 0) throw new StoreRefused('DENIED');
      if (used + need > quota) throw new StoreRefused('QUOTA');
      const { totalLimit: limit, minFree } = settings((await c.query<SettingsRow>(SETTINGS)).rows[0]!);
      if (diskFree) {
        // Считаем весь резерв, в том числе частично записанные файлы. Это консервативная оценка.
        const r = await c.query("SELECT coalesce(sum(size),0) AS pending FROM archive_store_files WHERE state='reserved'");
        if (await diskFree() < minFree + Number(r.rows[0].pending) + need) throw new StoreRefused('FULL');
      }
      if (limit > 0) {
        const all = await c.query<{ used: string }>(`SELECT coalesce(sum(size), 0) AS used FROM archive_store_files`);
        if (Number(all.rows[0]!.used) + need > limit) throw new StoreRefused('FULL');
      }
      for (const f of files) {
        await c.query(
          `INSERT INTO archive_store_files (id, owner_id, kind, dossier_id, item_id, archive_id, format, mime, size, sha256, temp_owner)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [f.id, f.ownerId, f.kind, f.dossierId, f.itemId, f.archiveId, f.format, f.mime, f.size, f.sha256, f.tempOwner ?? null],
        );
      }
    });
  }

  async describeMedia(id: string, file: Pick<StoredArchiveFile, 'format' | 'mime' | 'sha256'>) {
    const r = await this.db.query(`UPDATE archive_store_files SET format=$2, mime=$3, sha256=$4
      WHERE id=$1 AND state='reserved' AND kind IN ('media', 'archive') AND NOT pending_delete`, [id, file.format, file.mime, file.sha256]);
    if (r.rowCount !== 1) throw new Conflict('MEDIA_FILE_GONE');
  }

  async commit(ids: string[]) {
    const r = await this.db.query(`UPDATE archive_store_files SET state = 'stored', stored_at = now()
      WHERE id = ANY($1::uuid[]) AND state='reserved' AND NOT pending_delete`, [ids.filter(isUuid)]);
    if (r.rowCount !== ids.length) throw new Conflict('MEDIA_FILE_GONE');
  }

  async get(id: string) {
    if (!isUuid(id)) return null;
    const r = await this.db.query<FileRow>(`SELECT ${COLS} FROM archive_store_files WHERE id = $1 AND NOT pending_delete`, [id]);
    return r.rows[0] ? file(r.rows[0]) : null;
  }

  async remove(ids: string[]) {
    const r = await this.db.query<FileRow>(`DELETE FROM archive_store_files WHERE id = ANY($1::uuid[]) RETURNING ${COLS}`, [ids.filter(isUuid)]);
    return r.rows.map(file);
  }

  async attach(id: string, itemId: string, dossierId: string) {
    const r = await this.db.query(
      `UPDATE archive_store_files SET item_id = $2
       WHERE id = $1 AND dossier_id = $3 AND kind = 'media' AND state = 'stored'
         AND item_id IS NULL AND NOT pending_delete
         AND EXISTS (SELECT 1 FROM dossier_items WHERE id = $2 AND dossier_id = $3 AND type = 'media')`,
      [id, itemId, dossierId],
    );
    if (r.rowCount !== 1) throw new Conflict('MEDIA_FILE_GONE');
  }

  async adopt(id: string, ownerId: string, itemId: string, dossierId: string) {
    const r = await this.db.query(
      `UPDATE archive_store_files SET item_id = $3, dossier_id = $4
       WHERE id = $1 AND owner_id = $2 AND kind = 'media' AND state = 'stored'
         AND item_id IS NULL AND NOT pending_delete
         AND EXISTS (SELECT 1 FROM dossier_items WHERE id = $3 AND dossier_id = $4 AND type = 'media')`,
      [id, ownerId, itemId, dossierId],
    );
    if (r.rowCount !== 1) throw new Conflict('MEDIA_FILE_GONE');
  }

  async markDeleting(ids: string[], before?: Date, reserved = false) {
    const r = await this.db.query<FileRow>(
      `UPDATE archive_store_files SET pending_delete = true WHERE id = ANY($1::uuid[])
       AND ($2::timestamptz IS NULL OR (created_at < $2 AND CASE WHEN $3 THEN state = 'reserved'
         ELSE state = 'stored' AND kind = 'media' AND item_id IS NULL END))
       RETURNING ${COLS}`,
      [ids.filter(isUuid), before ?? null, reserved],
    );
    return r.rows.map(file);
  }

  async pendingDeletes() {
    return (await this.db.query<FileRow>(`SELECT ${COLS} FROM archive_store_files WHERE pending_delete LIMIT 500`)).rows.map(file);
  }

  async unattached(before: Date) {
    const r = await this.db.query<FileRow>(
      `SELECT ${COLS} FROM archive_store_files WHERE state = 'stored' AND kind = 'media' AND item_id IS NULL AND created_at < $1`,
      [before],
    );
    return r.rows.map(file);
  }

  async dropOrphanArchives(before: Date) {
    // Час от stored_at, а не created_at: место занимается до загрузки, а она сама может идти дольше часа.
    const r = await this.db.query<FileRow>(
      `UPDATE archive_store_files f SET pending_delete = true
        WHERE f.state = 'stored' AND f.kind = 'archive' AND f.stored_at < $1 AND NOT f.pending_delete
          AND NOT EXISTS (
            SELECT 1 FROM dossier_items i JOIN dossiers d ON d.id = i.dossier_id
             WHERE i.dossier_id = f.dossier_id AND d.deleted_at IS NULL AND i.type = 'link'
               AND jsonb_path_exists(i.data, '$.archives[*].files[*].storeId ? (@ == $id)', jsonb_build_object('id', f.id::text)))
       RETURNING ${COLS}`,
      [before],
    );
    return r.rows.map(file);
  }

  async byDossier(dossierId: string, itemId?: string) {
    if (!isUuid(dossierId) || (itemId !== undefined && !isUuid(itemId))) return [];
    const r = await this.db.query<FileRow>(
      `SELECT ${COLS} FROM archive_store_files WHERE dossier_id = $1 AND ($2::uuid IS NULL OR item_id = $2)`,
      [dossierId, itemId ?? null],
    );
    return r.rows.map(file);
  }

  async stale(before: Date) {
    const r = await this.db.query<FileRow>(`SELECT ${COLS} FROM archive_store_files WHERE state = 'reserved' AND created_at < $1`, [before]);
    return r.rows.map(file);
  }
}
