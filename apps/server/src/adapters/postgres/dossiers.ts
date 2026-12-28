import { createHash } from 'node:crypto';
import type { Dossier, DossierItem, DossierSummary, Share, Tag } from '@ft/shared';
import { DOSSIERS_SHOWN, isUuid } from '@ft/shared';
import type { DossierAttr, DossierContent, DossierHead, DossierPatch, DossierRepo, ListFilter, Scope, UidMatch } from '../../ports.ts';
import { inChunks, json, likePattern, lockAndBump, replaceTags, tagsJsonSql, tagsFilterSql, mustUuid, newObjectId, notFound, reads, tx, type Db, type Tx, findPublicId, setVisibilitySql } from './db.ts';
import { releaseSnapshots } from './searches.ts';

// Досье в PostgreSQL: dossiers + dossier_items (тело элемента — jsonb data по типу), dossier_members,
// dossier_shares, media. Удаление мягкое (deleted_at).
//
// Медиа: файлового хранилища (S3) пока нет, поэтому изображение остаётся в data.url элемента
// (data URL или внешняя ссылка), а в media — запись-«паспорт» с sha256 этой строки и ключом inline/…
// Обложка — cover_media_id; её URL берётся из элемента досье с тем же media_id.

const ITEM_BASE = new Set(['id', 'type', 'position', 'source', 'createdAt']);

interface ItemRow {
  id: string;
  type: DossierItem['type'];
  data: Record<string, unknown>;
  source: DossierItem['source'] | null;
  position: number;
  media_id: string | null;
  created_at: Date;
}

const toItem = (r: ItemRow): DossierItem =>
  ({
    ...r.data,
    id: r.id,
    type: r.type,
    position: r.position,
    ...(r.source ? { source: r.source } : {}),
    createdAt: r.created_at.toISOString(),
  }) as DossierItem;

/** Тело элемента для колонки data: всё, кроме общих полей (они в своих колонках). */
function itemData(item: DossierItem): Record<string, unknown> {
  return Object.fromEntries(Object.entries(item).filter(([k, v]) => !ITEM_BASE.has(k) && v !== undefined));
}

function mimeOf(url: string): string {
  const m = /^data:([\w.+-]+\/[\w.+-]+)[;,]/.exec(url);
  if (m) return m[1]!;
  const ext = /\.(jpe?g|png|gif|webp|svg|bmp|heic)(\?|#|$)/i.exec(url)?.[1]?.toLowerCase();
  return ext ? `image/${ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext}` : 'application/octet-stream';
}

/** Запись media для изображения элемента; одинаковое изображение у владельца — одна запись. */
async function upsertMedia(c: Tx, ownerId: string, url: string, name?: string): Promise<string> {
  const sha = createHash('sha256').update(url).digest();
  const r = await c.query<{ id: string }>(
    `INSERT INTO media (owner_id, storage_key, mime, size_bytes, sha256, original_name)
     VALUES ($1::uuid, 'inline/' || $1::text || '/' || encode($4, 'hex'), $2, $3, $4, $5)
     ON CONFLICT (owner_id, sha256) DO UPDATE SET original_name = coalesce(media.original_name, EXCLUDED.original_name)
     RETURNING id`,
    [ownerId, mimeOf(url), Buffer.byteLength(url), sha, name ?? null],
  );
  return r.rows[0]!.id;
}

/** Вставка элементов досье пачками (с записями media для изображений); возвращает media_id каждого или null. */
async function insertItems(c: Tx, ownerId: string, dossierId: string, items: DossierItem[], actorId: string): Promise<(string | null)[]> {
  const media: (string | null)[] = [];
  const rows = [];
  for (const item of items) {
    const data = itemData(item);
    let mediaId: string | null = null;
    if (item.type === 'media') {
      mediaId = await upsertMedia(c, ownerId, item.url, item.caption);
      data.mediaId = mediaId;
    }
    media.push(mediaId);
    // Время создания — из элемента: у импортированного оно из файла (иначе все заметки получили бы время импорта).
    // Нечитаемая дата (файл импорта — чужие данные) — время вставки.
    const created = Date.parse(item.createdAt);
    rows.push({
      id: newObjectId(item.id), type: item.type, data, source: item.source, position: item.position, media_id: mediaId,
      created_at: Number.isFinite(created) ? new Date(created).toISOString() : null,
    });
  }
  await inChunks(rows, async (part) => {
    await c.query(
      `INSERT INTO dossier_items (id, dossier_id, type, data, source, position, media_id, created_by, created_at)
       SELECT i.id, $1::uuid, i.type, i.data, i.source, i.position, i.media_id, $2::uuid, COALESCE(i.created_at, now())
       FROM jsonb_to_recordset($3::jsonb)
         AS i(id uuid, type dossier_item_type, data jsonb, source jsonb, position double precision, media_id uuid, created_at timestamptz)`,
      [dossierId, actorId, part],
    );
  });
  // Снимок поиска в досье больше не удаляется при чистке истории.
  // Только свой поиск: id чужого в элементе досье не должен менять чужую историю.
  const searches = items.flatMap((i) => (i.type === 'snapshot' && isUuid(i.searchId) ? [i.searchId] : []));
  if (searches.length) await c.query(`UPDATE search_jobs SET pinned = true WHERE id = ANY($1::uuid[]) AND user_id = $2`, [searches, actorId]);
  return media;
}

/** Участники группы: только существующие досье и не сама группа; порядок — как пришёл. */
async function replaceMembers(c: Tx, groupId: string, memberIds: string[]) {
  await c.query(`DELETE FROM dossier_members WHERE group_id = $1`, [groupId]);
  await c.query(
    `INSERT INTO dossier_members (group_id, member_id, position)
     SELECT $1, d.id, m.ord FROM unnest($2::text[]) WITH ORDINALITY AS m(member_id, ord)
     JOIN dossiers d ON d.id::text = m.member_id AND d.deleted_at IS NULL AND d.id <> $1
     ON CONFLICT DO NOTHING`,
    [groupId, memberIds],
  );
}

export class PgDossiers implements DossierRepo {
  constructor(private db: Db) {}

  async list(userId: string, scope: Exclude<Scope, 'public'>, filter: ListFilter = {}): Promise<DossierSummary[]> {
    const r = await this.db.query<{
      id: string; owner_id: string; kind: Dossier['kind']; title: string; tags: Tag[]; visibility: Dossier['visibility'];
      updated_at: Date; item_count: number; cover_url: string | null; role: DossierSummary['role'];
    }>(
      `SELECT d.id, d.owner_id, d.kind, d.title, ${tagsJsonSql('dossier', 'd.id')} AS tags, d.visibility, d.updated_at,
              (SELECT count(*)::int FROM dossier_items i WHERE i.dossier_id = d.id) AS item_count,
              ${filter.noCovers ? 'NULL::text' : `(SELECT i.data->>'url' FROM dossier_items i WHERE i.dossier_id = d.id AND i.media_id = d.cover_media_id LIMIT 1)`} AS cover_url,
              CASE WHEN d.owner_id = $1 THEN 'owner' ELSE s.role::text END AS role
       FROM dossiers d
       LEFT JOIN dossier_shares s ON s.dossier_id = d.id AND s.user_id = $1 AND d.visibility <> 'private'
       WHERE d.deleted_at IS NULL
         AND CASE $2::text
               WHEN 'mine'   THEN d.owner_id = $1
               WHEN 'shared' THEN d.owner_id <> $1 AND s.user_id IS NOT NULL
               ELSE               d.owner_id = $1 OR s.user_id IS NOT NULL
             END
         AND ($3::text IS NULL OR d.title ILIKE $3)
         AND ${tagsFilterSql('dossier', 'd.id', '$4', '$1')}
       ORDER BY d.title, d.id
       LIMIT $5`,
      // С обложками (они бывают по мегабайту) — не больше, чем показывает страница, и ещё одно: знак, что есть другие.
      [userId, scope, likePattern(filter.title), (filter.tagIds ?? []).filter(isUuid), filter.noCovers ? null : DOSSIERS_SHOWN + 1],
    );
    return r.rows.map((x) => ({
      id: x.id, ownerId: x.owner_id, kind: x.kind, title: x.title, tags: x.tags, visibility: x.visibility,
      coverMediaUrl: x.cover_url, updatedAt: x.updated_at.toISOString(), itemCount: x.item_count, role: x.role,
    }));
  }

  findPublic(token: string) {
    return findPublicId(this.db, 'dossiers', token);
  }

  async heads(ids: string[], opts: { noCovers?: boolean } = {}): Promise<DossierHead[]> {
    const uuids = [...new Set(ids.filter(isUuid))];
    if (!uuids.length) return [];
    const r = await this.db.query<{
      id: string; owner_id: string; kind: Dossier['kind']; title: string; visibility: Dossier['visibility']; public_token: string | null; cover_url: string | null; shares: Share[];
    }>(
      `SELECT d.id, d.owner_id, d.kind, d.title, d.visibility, d.public_token,
              ${opts.noCovers ? 'NULL::text' : `(SELECT i.data->>'url' FROM dossier_items i WHERE i.dossier_id = d.id AND i.media_id = d.cover_media_id LIMIT 1)`} AS cover_url,
              coalesce((SELECT jsonb_agg(jsonb_build_object('userId', s.user_id, 'displayName', u.display_name, 'role', s.role) ORDER BY s.created_at)
                        FROM dossier_shares s JOIN users u ON u.id = s.user_id WHERE s.dossier_id = d.id), '[]'::jsonb) AS shares
       FROM dossiers d WHERE d.id = ANY($1::uuid[]) AND d.deleted_at IS NULL`,
      [uuids],
    );
    return r.rows.map((x) => ({ id: x.id, ownerId: x.owner_id, kind: x.kind, title: x.title, visibility: x.visibility, publicToken: x.public_token, coverMediaUrl: x.cover_url, shares: x.shares }));
  }

  async attrs(userId: string, key: string): Promise<DossierAttr[]> {
    // Права — как в list: владелец или тот, кому досье расшарено.
    const r = await this.db.query<{ id: string; kind: Dossier['kind']; title: string; value: string }>(
      `SELECT d.id, d.kind, d.title, i.data->>'value' AS value
       FROM dossiers d
       LEFT JOIN dossier_shares s ON s.dossier_id = d.id AND s.user_id = $1 AND d.visibility <> 'private'
       JOIN dossier_items i ON i.dossier_id = d.id AND i.type = 'attribute' AND i.data @> $2::jsonb AND i.data->>'value' IS NOT NULL
       WHERE d.deleted_at IS NULL AND (d.owner_id = $1 OR s.user_id IS NOT NULL)
       ORDER BY d.title, d.id`,
      [userId, json({ key })],
    );
    return r.rows.map((x) => ({ value: x.value, dossier: { id: x.id, kind: x.kind, title: x.title } }));
  }

  async get(id: string): Promise<Dossier | null> {
    if (!isUuid(id)) return null;
    const d = (
      await this.db.query<{
        id: string; uid: string; owner_id: string; kind: Dossier['kind']; title: string; summary_md: string; tags: Tag[];
        visibility: Dossier['visibility']; public_token: string | null; cover_media_id: string | null; version: number; updated_at: Date;
      }>(
        `SELECT id, uid, owner_id, kind, title, summary_md, ${tagsJsonSql('dossier', 'dossiers.id')} AS tags, visibility, public_token, cover_media_id, version, updated_at
         FROM dossiers WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      )
    ).rows[0];
    if (!d) return null;
    const [items, shares, members] = await reads(this.db, [
      () => this.db.query<ItemRow>(
        `SELECT id, type, data, source, position, media_id, created_at FROM dossier_items
         WHERE dossier_id = $1 ORDER BY position, created_at`,
        [id],
      ),
      () => this.db.query<{ user_id: string; display_name: string; role: Share['role'] }>(
        `SELECT s.user_id, u.display_name, s.role FROM dossier_shares s JOIN users u ON u.id = s.user_id
         WHERE s.dossier_id = $1 ORDER BY s.created_at`,
        [id],
      ),
      () => this.db.query<{ member_id: string }>(
        `SELECT m.member_id FROM dossier_members m JOIN dossiers x ON x.id = m.member_id AND x.deleted_at IS NULL
         WHERE m.group_id = $1 ORDER BY m.position, x.title`,
        [id],
      ),
    ]);
    const cover = d.cover_media_id ? items.rows.find((i) => i.media_id === d.cover_media_id) : undefined;
    return {
      id: d.id,
      uid: d.uid,
      ownerId: d.owner_id,
      kind: d.kind,
      title: d.title,
      summaryMd: d.summary_md,
      tags: d.tags,
      visibility: d.visibility,
      publicToken: d.public_token,
      shares: shares.rows.map((s) => ({ userId: s.user_id, displayName: s.display_name, role: s.role })),
      memberIds: members.rows.map((m) => m.member_id),
      coverMediaUrl: typeof cover?.data.url === 'string' ? cover.data.url : null,
      items: items.rows.map(toItem),
      version: d.version,
      updatedAt: d.updated_at.toISOString(),
    };
  }

  private async reload(id: string): Promise<Dossier> {
    return (await this.get(id)) ?? notFound();
  }

  async create(input: Pick<Dossier, 'ownerId' | 'kind' | 'title' | 'summaryMd'> & { uid?: string }) {
    const r = await this.db.query<{ id: string }>(
      `INSERT INTO dossiers (owner_id, kind, title, summary_md, uid) VALUES ($1, $2, $3, $4, coalesce($5::uuid, gen_random_uuid())) RETURNING id`,
      [input.ownerId, input.kind, input.title, input.summaryMd, isUuid(input.uid) ? input.uid : null],
    );
    return this.reload(r.rows[0]!.id);
  }

  async findByUid(ownerId: string, uids: string[]): Promise<UidMatch[]> {
    const r = await this.db.query<UidMatch>(
      `SELECT id, uid, title, version FROM dossiers WHERE owner_id = $1 AND uid = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [ownerId, uids.filter(isUuid)],
    );
    return r.rows;
  }

  async replaceContent(id: string, content: DossierContent, actorId: string) {
    await tx(this.db, async (c) => {
      const { ownerId } = await lockAndBump(c, 'dossiers', id);
      await c.query(`UPDATE dossiers SET kind = $2, title = $3, summary_md = $4, cover_media_id = NULL WHERE id = $1`, [
        id, content.kind, content.title, content.summaryMd,
      ]);
      await replaceTags(c, 'dossier', id, content.tagIds);
      await replaceMembers(c, id, content.memberIds);
      await c.query(`DELETE FROM dossier_items WHERE dossier_id = $1`, [id]);
      const media = await insertItems(c, ownerId, id, content.items, actorId);
      const cover = media[content.items.findIndex((i) => i.type === 'media' && i.url === content.coverMediaUrl)];
      if (cover) await c.query(`UPDATE dossiers SET cover_media_id = $2 WHERE id = $1`, [id, cover]);
    });
    return this.reload(id);
  }

  async update(
    id: string,
    version: number,
    patch: DossierPatch,
  ) {
    await tx(this.db, async (c) => {
      await lockAndBump(c, 'dossiers', id, version);
      const sets: string[] = [];
      const vals: unknown[] = [id];
      const set = (col: string, v: unknown) => {
        vals.push(v);
        sets.push(`${col} = $${vals.length}`);
      };
      if (patch.title !== undefined) set('title', patch.title);
      if (patch.summaryMd !== undefined) set('summary_md', patch.summaryMd);
      if (patch.visibility !== undefined) setVisibilitySql(patch.visibility, sets, vals);
      if (patch.coverMediaUrl !== undefined) {
        // Обложка — одно из изображений этого досье.
        const m = patch.coverMediaUrl
          ? (await c.query<{ media_id: string }>(
              `SELECT media_id FROM dossier_items WHERE dossier_id = $1 AND type = 'media' AND data->>'url' = $2 LIMIT 1`,
              [id, patch.coverMediaUrl],
            )).rows[0]?.media_id ?? null
          : null;
        set('cover_media_id', m);
      }
      if (sets.length) await c.query(`UPDATE dossiers SET ${sets.join(', ')} WHERE id = $1`, vals);
      if (patch.tagIds !== undefined) await replaceTags(c, 'dossier', id, patch.tagIds);
      if (patch.memberIds !== undefined) await replaceMembers(c, id, patch.memberIds);
    });
    return this.reload(id);
  }

  async addItem(id: string, item: DossierItem, actorId: string) {
    return this.addItems(id, [item], actorId);
  }

  async addItems(id: string, items: DossierItem[], actorId: string) {
    await tx(this.db, async (c) => {
      const { ownerId } = await lockAndBump(c, 'dossiers', id);
      await insertItems(c, ownerId, id, items, actorId);
    });
    return this.reload(id);
  }

  async updateItem(id: string, item: DossierItem) {
    await tx(this.db, async (c) => {
      const { ownerId } = await lockAndBump(c, 'dossiers', id);
      const data = itemData(item);
      let mediaId: string | null = null;
      if (item.type === 'media') {
        mediaId = await upsertMedia(c, ownerId, item.url, item.caption);
        data.mediaId = mediaId;
      }
      const r = await c.query(
        `UPDATE dossier_items SET type = $3, data = $4::jsonb, source = $5::jsonb, position = $6, media_id = $7
         WHERE id = $1 AND dossier_id = $2`,
        [mustUuid(item.id), id, item.type, json(data), item.source ? json(item.source) : null, item.position, mediaId],
      );
      if (!r.rowCount) notFound();
    });
    return this.reload(id);
  }

  async removeItem(id: string, itemId: string) {
    await tx(this.db, async (c) => {
      await lockAndBump(c, 'dossiers', id);
      if (!isUuid(itemId)) return;
      const r = await c.query<{ media_id: string | null; search_id: string | null }>(
        `DELETE FROM dossier_items WHERE id = $1 AND dossier_id = $2
         RETURNING media_id, CASE WHEN type = 'snapshot' THEN data->>'searchId' END AS search_id`,
        [itemId, id],
      );
      await releaseSnapshots(c, [r.rows[0]?.search_id]);
      // Удалили изображение-обложку — обложки больше нет (если та же картинка не осталась другим элементом).
      const mediaId = r.rows[0]?.media_id;
      if (mediaId) {
        await c.query(
          `UPDATE dossiers SET cover_media_id = NULL WHERE id = $1 AND cover_media_id = $2
             AND NOT EXISTS (SELECT 1 FROM dossier_items WHERE dossier_id = $1 AND media_id = $2)`,
          [id, mediaId],
        );
      }
    });
    return this.reload(id);
  }

  async reorderItems(id: string, orderedIds: string[]) {
    await tx(this.db, async (c) => {
      await lockAndBump(c, 'dossiers', id);
      await c.query(
        `UPDATE dossier_items i SET position = o.ord - 1
         FROM unnest($2::text[]) WITH ORDINALITY AS o(item_id, ord)
         WHERE i.dossier_id = $1 AND i.id::text = o.item_id`,
        [id, orderedIds],
      );
    });
    return this.reload(id);
  }

  async setShares(id: string, shares: Share[], actorId: string, expected: number, publish: boolean) {
    await tx(this.db, async (c) => {
      const { ownerId } = await lockAndBump(c, 'dossiers', id, expected);
      if (ownerId !== actorId) notFound();
      if (publish) await c.query(`UPDATE dossiers SET visibility = 'shared' WHERE id = $1 AND visibility = 'private'`, [id]);
      await c.query(`DELETE FROM dossier_shares WHERE dossier_id = $1`, [id]);
      const valid = shares.filter((s) => isUuid(s.userId));
      if (valid.length) {
        await c.query(
          `INSERT INTO dossier_shares (dossier_id, user_id, role, granted_by)
           SELECT $1, s.user_id, s.role, $3 FROM jsonb_to_recordset($2::jsonb) AS s(user_id uuid, role share_role)
           JOIN users u ON u.id = s.user_id`,
          [id, json(valid.map((s) => ({ user_id: s.userId, role: s.role }))), actorId],
        );
      }
    });
    return this.reload(id);
  }

  async remove(id: string) {
    if (!isUuid(id)) return;
    await tx(this.db, async (c) => {
      const r = await c.query(`UPDATE dossiers SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!r.rowCount) return;
      const used = await c.query<{ id: string }>(`SELECT data->>'searchId' AS id FROM dossier_items WHERE dossier_id = $1 AND type = 'snapshot'`, [id]);
      await releaseSnapshots(c, used.rows.map((x) => x.id));
    });
  }
}
