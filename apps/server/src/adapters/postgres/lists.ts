import { isUuid, normalizeListCell, droppedListKeys, listFillKey, listFillable, pindexedListColumns, type DataList, type DataListSummary, type ListCellEdit, type ListColumn, type ListRow, type Share, type Tag } from '@ft/shared';
import { VersionConflict, type DataListHead, type DataListPatch, type DataListRepo, type DataListRewrite, type DataListStamp, type ListFilter, type Scope } from '../../ports.ts';
import { json, likePattern, mustUuid, newObjectId, notFound, replaceTags, tagsFilterSql, tagsJsonSql, tx, type Db, type Q, type Tx, findPublicId, setVisibilitySql } from './db.ts';

// Списки в PostgreSQL: lists (свойства и структура — колонки в jsonb), list_rows (строка = jsonb «id колонки →
// значение», порядок — дробная position), list_shares, list_tags. Любая правка повышает lists.version; версию
// проверяют только правки свойств и структуры — правки строк между собой не конфликтуют.
// Строки наружу отдаёт только get(): проверки прав и лимитов идут через head() — список без строк.

const ROLE_SQL = `CASE WHEN l.owner_id = $1 THEN 'owner' WHEN s.role IS NOT NULL THEN s.role::text ELSE 'viewer' END`;
const ROW_COUNT_SQL = `(SELECT count(*)::int FROM list_rows r WHERE r.list_id = l.id)`;

/** Строк в одном INSERT / UPDATE: параметр — один jsonb-массив, большой набор режется на части. */
const BATCH = 5000;
/** Меньше такого шага между соседними position строки заново нумеруются: точность double не бесконечна. */
const MIN_STEP = 1e-6;

interface HeadRow {
  id: string; owner_id: string; title: string; description_md: string; tags: Tag[]; visibility: DataList['visibility']; public_token: string | null;
  columns: ListColumn[]; version: number; updated_at: Date; row_count: number; shares: Share[];
}

const toHead = (x: HeadRow): DataListHead => ({
  id: x.id, ownerId: x.owner_id, title: x.title, descriptionMd: x.description_md, tags: x.tags, visibility: x.visibility, publicToken: x.public_token,
  shares: x.shares, columns: x.columns, version: x.version, updatedAt: x.updated_at.toISOString(), rowCount: x.row_count,
});

async function selectHead(q: Q, id: string): Promise<DataListHead | null> {
  if (!isUuid(id)) return null;
  const r = await q.query<HeadRow>(
    `SELECT l.id, l.owner_id, l.title, l.description_md, ${tagsJsonSql('list', 'l.id')} AS tags, l.visibility, l.public_token, l.columns,
            l.version, l.updated_at, ${ROW_COUNT_SQL} AS row_count,
            coalesce((SELECT jsonb_agg(jsonb_build_object('userId', s.user_id, 'displayName', u.display_name, 'role', s.role) ORDER BY s.created_at)
                      FROM list_shares s JOIN users u ON u.id = s.user_id WHERE s.list_id = l.id), '[]'::jsonb) AS shares
     FROM lists l WHERE l.id = $1 AND l.deleted_at IS NULL`,
    [id],
  );
  return r.rows[0] ? toHead(r.rows[0]) : null;
}

/** Блокирует список на время правки; expected — версия, с которой правку готовили (свойства и структура). */
async function lock(c: Tx, id: string, expected?: number): Promise<{ columns: ListColumn[]; ownerId: string }> {
  mustUuid(id);
  const r = await c.query<{ version: number; columns: ListColumn[]; owner_id: string }>(
    `SELECT version, columns, owner_id FROM lists WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [id],
  );
  const row = r.rows[0] ?? notFound();
  if (expected !== undefined && row.version !== expected) throw new VersionConflict(row.version);
  return { columns: row.columns, ownerId: row.owner_id };
}

/**
 * Правка строк: версия не растёт — она у свойств и структуры, а запись строк (в том числе идущий часами поиск
 * списком) не должна делать чужую правку названия, тегов или колонок конфликтом. Меняется только время правки.
 */
async function touch(c: Tx, id: string): Promise<DataListStamp> {
  const r = await c.query<{ version: number; updated_at: Date }>(
    `UPDATE lists SET updated_at = now() WHERE id = $1 RETURNING version, updated_at`,
    [id],
  );
  const row = r.rows[0] ?? notFound();
  return { version: row.version, updatedAt: row.updated_at.toISOString() };
}

/** Правка свойств, структуры или доступа: новая версия. */
async function bump(c: Tx, id: string): Promise<DataListStamp> {
  const r = await c.query<{ version: number; updated_at: Date }>(
    `UPDATE lists SET version = version + 1 WHERE id = $1 RETURNING version, updated_at`,
    [id],
  );
  const row = r.rows[0] ?? notFound();
  return { version: row.version, updatedAt: row.updated_at.toISOString() };
}

/** Ячейки в виде, в каком они хранятся: только колонки списка, значения приведены к типу, пустых нет. */
function storedCells(cells: Record<string, string>, types: ReadonlyMap<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(cells)) {
    const type = types.get(key);
    const v = type === undefined ? '' : normalizeListCell(type, value);
    if (v) out[key] = v;
  }
  return out;
}

/** Ключ строки (значение или заливка колонки) → тип, как listCellType; словарём — строк бывает сто тысяч. */
const columnTypes = (columns: readonly ListColumn[]) =>
  new Map(columns.flatMap((c) => [[c.id, c.type], ...(listFillable(c.type) ? [[listFillKey(c.id), 'color']] : [])] as [string, string][]));

/**
 * Позиции для n новых строк перед строкой с номером at (нет или за концом — после последней): между соседями,
 * остальные строки не трогаются. Когда между соседями уже не втиснуться, строки списка нумеруются заново.
 */
async function positionsFor(c: Tx, id: string, n: number, at?: number): Promise<number[]> {
  const spread = (lo: number, step: number) => Array.from({ length: n }, (_, i) => lo + step * (i + 1));
  const append = async () => {
    const r = await c.query<{ max: number | null }>(`SELECT max(position) AS max FROM list_rows WHERE list_id = $1`, [id]);
    return spread(r.rows[0]?.max ?? 0, 1);
  };
  if (at === undefined) return append();
  const around = async () => {
    // Соседи: строка перед местом вставки (если оно не в начале) и строка на этом месте.
    const r = await c.query<{ position: number }>(
      `SELECT position FROM list_rows WHERE list_id = $1 ORDER BY position, id OFFSET $2 LIMIT $3`,
      [id, Math.max(at - 1, 0), at > 0 ? 2 : 1],
    );
    const ps = r.rows.map((x) => x.position);
    return at > 0 ? { before: ps[0], after: ps[1] } : { before: undefined, after: ps[0] };
  };
  let { before, after } = await around();
  if (after === undefined) return append();
  if (before === undefined) return spread(after - n - 1, 1);
  if ((after - before) / (n + 1) < MIN_STEP) {
    await c.query(
      `UPDATE list_rows r SET position = x.rn
       FROM (SELECT id, row_number() OVER (ORDER BY position, id) AS rn FROM list_rows WHERE list_id = $1) x
       WHERE r.id = x.id AND r.position <> x.rn`,
      [id],
    );
    ({ before, after } = await around());
    if (before === undefined || after === undefined) return append();
  }
  return spread(before, (after - before) / (n + 1));
}

/** Новые строки; строка с уже занятым id — повтор запроса: второй раз не добавляется. */
async function insertRows(c: Tx, id: string, rows: ListRow[], columns: readonly ListColumn[], at?: number) {
  if (!rows.length) return;
  const types = columnTypes(columns);
  const positions = await positionsFor(c, id, rows.length, at);
  const data = rows.map((r, i) => ({ id: newObjectId(r.id), position: positions[i], cells: storedCells(r.cells, types) }));
  for (let i = 0; i < data.length; i += BATCH) {
    await c.query(
      `INSERT INTO list_rows (id, list_id, position, cells)
       SELECT r.id, $1, r.position, r.cells FROM jsonb_to_recordset($2::jsonb) AS r(id uuid, position float8, cells jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [id, json(data.slice(i, i + BATCH))],
    );
  }
}

export class PgLists implements DataListRepo {
  constructor(private db: Db) {}

  async list(userId: string, scope: Exclude<Scope, 'public'>, filter: ListFilter = {}): Promise<DataListSummary[]> {
    const r = await this.db.query<{
      id: string; owner_id: string; title: string; tags: Tag[]; visibility: DataList['visibility']; updated_at: Date;
      columns: ListColumn[]; row_count: number; role: DataListSummary['role'];
    }>(
      `SELECT l.id, l.owner_id, l.title, ${tagsJsonSql('list', 'l.id')} AS tags, l.visibility, l.updated_at, l.columns,
              ${ROW_COUNT_SQL} AS row_count, ${ROLE_SQL} AS role
       FROM lists l
       LEFT JOIN list_shares s ON s.list_id = l.id AND s.user_id = $1 AND l.visibility <> 'private'
       WHERE l.deleted_at IS NULL
         AND CASE $2::text
               WHEN 'mine'   THEN l.owner_id = $1
               WHEN 'shared' THEN l.owner_id <> $1 AND s.user_id IS NOT NULL
               ELSE               l.owner_id = $1 OR s.user_id IS NOT NULL
             END
         AND ($3::text IS NULL OR l.title ILIKE $3)
         AND ${tagsFilterSql('list', 'l.id', '$4', '$1')}
       ORDER BY l.title, l.id`,
      [userId, scope, likePattern(filter.title), (filter.tagIds ?? []).filter(isUuid)],
    );
    return r.rows.map((x) => ({
      id: x.id, ownerId: x.owner_id, title: x.title, tags: x.tags, visibility: x.visibility, updatedAt: x.updated_at.toISOString(),
      columns: x.columns, rowCount: x.row_count, role: x.role,
    }));
  }

  findPublic(token: string) {
    return findPublicId(this.db, 'lists', token);
  }

  head(id: string): Promise<DataListHead | null> {
    return selectHead(this.db, id);
  }

  async get(id: string): Promise<DataList | null> {
    const head = await selectHead(this.db, id);
    if (!head) return null;
    const rows = await this.db.query<ListRow>(`SELECT id, cells FROM list_rows WHERE list_id = $1 ORDER BY position, id`, [id]);
    const { rowCount: _n, ...list } = head;
    return { ...list, rows: rows.rows };
  }

  private async reload(id: string): Promise<DataList> {
    return (await this.get(id)) ?? notFound();
  }

  async create(input: Pick<DataList, 'ownerId' | 'title' | 'descriptionMd'> & { columns?: ListColumn[]; rows?: ListRow[] }) {
    const id = await tx(this.db, async (c) => {
      const columns = input.columns ?? [];
      const r = await c.query<{ id: string }>(
        `INSERT INTO lists (owner_id, title, description_md, columns) VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
        [input.ownerId, input.title, input.descriptionMd, json(columns)],
      );
      await insertRows(c, r.rows[0]!.id, input.rows ?? [], columns);
      return r.rows[0]!.id;
    });
    return this.reload(id);
  }

  async update(id: string, version: number, patch: DataListPatch) {
    await tx(this.db, async (c) => {
      await lock(c, id, version);
      const sets: string[] = [];
      const vals: unknown[] = [id];
      const set = (col: string, v: unknown) => {
        vals.push(v);
        sets.push(`${col} = $${vals.length}`);
      };
      if (patch.title !== undefined) set('title', patch.title);
      if (patch.descriptionMd !== undefined) set('description_md', patch.descriptionMd);
      if (patch.visibility !== undefined) setVisibilitySql(patch.visibility, sets, vals);
      if (sets.length) await c.query(`UPDATE lists SET ${sets.join(', ')} WHERE id = $1`, vals);
      if (patch.tagIds !== undefined) await replaceTags(c, 'list', id, patch.tagIds);
      await bump(c, id);
    });
    return this.reload(id);
  }

  async saveColumns(id: string, version: number, columns: ListColumn[]) {
    await tx(this.db, async (c) => {
      const before = (await lock(c, id, version)).columns;
      await c.query(`UPDATE lists SET columns = $2::jsonb WHERE id = $1`, [id, json(columns)]);
      // Как rowsForColumns: ненужные ключи стираются, в колонках, ставших PIndex, остаются только его значения.
      const drop = droppedListKeys(before, columns);
      if (drop.length) await c.query(`UPDATE list_rows SET cells = cells - $2::text[] WHERE list_id = $1 AND cells ?| $2::text[]`, [id, drop]);
      for (const { id: columnId } of pindexedListColumns(before, columns)) {
        await c.query(
          `UPDATE list_rows r
           SET cells = CASE WHEN x.v ~ '^[+-]?[0-3]$' THEN r.cells || jsonb_build_object($2::text, regexp_replace(x.v, '^\\+|^-(?=0)', '')) ELSE r.cells - $2::text END
           FROM (SELECT id, translate(btrim(cells ->> $2::text, E' \\t\\n'), '−–', '--') AS v FROM list_rows WHERE list_id = $1 AND cells ? $2::text) x
           WHERE r.id = x.id AND r.list_id = $1`,
          [id, columnId],
        );
      }
      await bump(c, id);
    });
    return this.reload(id);
  }

  addRows(id: string, rows: ListRow[], at?: number): Promise<DataListStamp> {
    return tx(this.db, async (c) => {
      const { columns } = await lock(c, id);
      await insertRows(c, id, rows, columns, at);
      return touch(c, id);
    });
  }

  setCells(id: string, edits: ListCellEdit[]): Promise<DataListStamp> {
    return tx(this.db, async (c) => {
      const types = columnTypes((await lock(c, id)).columns);
      // Правки одной строки сводятся в «записать» и «стереть»; из нескольких правок ячейки действует последняя.
      const byRow = new Map<string, Map<string, string>>();
      for (const e of edits) {
        const type = types.get(e.columnId);
        if (type === undefined || !isUuid(e.rowId)) continue;
        const row = byRow.get(e.rowId) ?? new Map<string, string>();
        row.set(e.columnId, normalizeListCell(type, e.value));
        byRow.set(e.rowId, row);
      }
      const data = [...byRow].map(([rowId, cells]) => ({
        id: rowId,
        set: Object.fromEntries([...cells].filter(([, v]) => v)),
        del: [...cells].filter(([, v]) => !v).map(([columnId]) => columnId),
      }));
      for (let i = 0; i < data.length; i += BATCH) {
        await c.query(
          `UPDATE list_rows r SET cells = (r.cells - e.del) || e.set
           FROM jsonb_to_recordset($2::jsonb) AS e(id uuid, set jsonb, del text[])
           WHERE r.id = e.id AND r.list_id = $1`,
          [id, json(data.slice(i, i + BATCH))],
        );
      }
      return touch(c, id);
    });
  }

  async row(id: string, rowId: string): Promise<ListRow | null> {
    if (!isUuid(id) || !isUuid(rowId)) return null;
    const r = await this.db.query<ListRow>('SELECT id, cells FROM list_rows WHERE id = $1 AND list_id = $2', [rowId, id]);
    return r.rows[0] ?? null;
  }

  async hasRows(id: string, rowIds: string[]) {
    if (!isUuid(id)) return 0;
    const r = await this.db.query<{ n: number }>('SELECT count(*)::int AS n FROM list_rows WHERE list_id = $1 AND id = ANY($2::uuid[])', [id, rowIds.filter(isUuid)]);
    return r.rows[0]?.n ?? 0;
  }

  removeRows(id: string, rowIds: string[]): Promise<DataListStamp> {
    return tx(this.db, async (c) => {
      await lock(c, id);
      await c.query(`DELETE FROM list_rows WHERE list_id = $1 AND id = ANY($2::uuid[])`, [id, rowIds.filter(isUuid)]);
      return touch(c, id);
    });
  }

  rewriteRows<R extends DataListRewrite>(id: string, version: number, fn: (rows: ListRow[], columns: ListColumn[]) => R): Promise<{ stamp: DataListStamp; result: R }> {
    return tx(this.db, async (c) => {
      const { columns } = await lock(c, id, version);
      const rows = await c.query<ListRow>(`SELECT id, cells FROM list_rows WHERE list_id = $1 ORDER BY position, id`, [id]);
      const result = fn(rows.rows, columns);
      const types = columnTypes(columns);
      for (let i = 0; i < result.changed.length; i += BATCH) {
        await c.query(
          `UPDATE list_rows r SET cells = e.cells FROM jsonb_to_recordset($2::jsonb) AS e(id uuid, cells jsonb)
           WHERE r.id = e.id AND r.list_id = $1`,
          [id, json(result.changed.slice(i, i + BATCH).map((r) => ({ id: r.id, cells: storedCells(r.cells, types) })))],
        );
      }
      if (result.removed.length) await c.query(`DELETE FROM list_rows WHERE list_id = $1 AND id = ANY($2::uuid[])`, [id, result.removed]);
      if (result.order) {
        // Список заблокирован, строк не прибавилось: порядок описывает их все.
        await c.query(
          `UPDATE list_rows r SET position = o.n
           FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, n)
           WHERE r.id = o.id AND r.list_id = $1 AND r.position <> o.n`,
          [id, result.order],
        );
      }
      return { stamp: await touch(c, id), result };
    });
  }

  async setShares(id: string, shares: Share[], actorId: string, expected: number, publish: boolean) {
    await tx(this.db, async (c) => {
      const { ownerId } = await lock(c, id, expected);
      if (ownerId !== actorId) notFound();
      if (publish) await c.query(`UPDATE lists SET visibility = 'shared' WHERE id = $1 AND visibility = 'private'`, [id]);
      await c.query(`DELETE FROM list_shares WHERE list_id = $1`, [id]);
      const valid = shares.filter((s) => isUuid(s.userId));
      if (valid.length) {
        await c.query(
          `INSERT INTO list_shares (list_id, user_id, role, granted_by)
           SELECT $1, s.user_id, s.role, $3 FROM jsonb_to_recordset($2::jsonb) AS s(user_id uuid, role share_role)
           JOIN users u ON u.id = s.user_id`,
          [id, json(valid.map((s) => ({ user_id: s.userId, role: s.role }))), actorId],
        );
      }
      await bump(c, id);
    });
    return this.reload(id);
  }

  async remove(id: string) {
    if (!isUuid(id)) return;
    await this.db.query(`UPDATE lists SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`, [id]);
  }
}
