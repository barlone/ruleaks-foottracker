import type pg from 'pg';
import { isUuid } from '@ft/shared';
import { VersionConflict } from '../../ports.ts';
import { newPublicToken } from '../../public/token.ts';

// Общие помощники PostgreSQL-хранилища (база ruleaksfoottracker, схема — packages/db/migrations).

export type Db = pg.Pool | pg.PoolClient;

/** Связь оборвалась в момент COMMIT. До сверки нельзя удалять загруженные файлы. */
export class CommitUnknown extends Error {}
export type Tx = pg.PoolClient;
export type Q = Pick<pg.Pool, 'query'>;

/** Транзакция: BEGIN … COMMIT, при ошибке — ROLLBACK. */
export async function tx<T>(pool: Db, fn: (c: Tx) => Promise<T>): Promise<T> {
  if ('release' in pool) return fn(pool);
  const c = await pool.connect();
  // У выданного соединения пул свой обработчик снимает: без этого обрыв посреди транзакции стал бы необработанным
  // исключением, и остановился бы весь сервер. Запрос при обрыве и так отклоняется — ошибка придёт вызвавшему.
  let lost: Error | undefined;
  const onLost = (e: Error) => { lost = e; };
  c.on('error', onLost);
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    try {
      await c.query('COMMIT');
    } catch (error) {
      if (error instanceof Error && 'severity' in error) throw error;
      throw new CommitUnknown('COMMIT_UNKNOWN', { cause: error });
    }
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    // Оборванное соединение пул выбрасывает. Свой обработчик снимаем после возврата: release уже поставил обработчик пула.
    c.release(lost);
    c.off('error', onLost);
  }
}

export function notFound(): never {
  throw new Error('NOT_FOUND');
}

/** Идентификатор из запроса, который не может быть uuid, — объекта заведомо нет. */
export function mustUuid(id: string): string {
  if (!isUuid(id)) notFound();
  return id;
}

/** Идентификатор нового объекта от клиента (узел графа, элемент досье) обязан быть uuid. */
export function newObjectId(id: string): string {
  if (!isUuid(id)) throw new Error('BAD_ID');
  return id;
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

/**
 * jsonb-параметр: node-postgres превращает JS-массивы в массивы PostgreSQL, поэтому сериализуем сами. Знак NUL и половинки суррогатных пар PostgreSQL в jsonb отвергает вместе со всем
 * значением, а приходят они из чужих ответов (сайты, шлюз): NUL выбрасывается, половинка становится «\ufffd».
 * JSON.stringify пишет и то и другое escape-последовательностями; «\\\\u0000» — текст с обратной чертой, его не трогаем.
 */
export function json(v: unknown): string {
  const s = JSON.stringify(v ?? null);
  return /\\u(?:0000|d[89a-f])/.test(s)
    ? s.replace(/\\(?:u([0-9a-f]{4})|.)/g, (m, hex?: string) => (hex === '0000' ? '' : hex && /^d[89a-f]/.test(hex) ? '\ufffd' : m))
    : s;
}

/**
 * Строка внутри jsonb-параметра: одиночный суррогат (эмодзи, разрезанный пополам) jsonb отвергает, а обычный
 * текстовый параметр превращает в «\ufffd» — делаем то же самое.
 */
export const wellFormed = (s: string): string => s.replace(/\p{Cs}/gu, '\ufffd');

const CHUNK_ROWS = 500;
const CHUNK_BYTES = 8 * 1024 * 1024;

/** Массовая вставка: строки пачками как jsonb-массив для jsonb_to_recordset; пачка ограничена и числом, и объёмом. */
export async function inChunks(rows: unknown[], run: (rows: string, count: number) => Promise<void>) {
  let part: string[] = [];
  let size = 0;
  const flush = async () => {
    if (part.length) await run(`[${part.join(',')}]`, part.length);
    part = [];
    size = 0;
  };
  for (const row of rows) {
    const text = json(row);
    if (part.length === CHUNK_ROWS || size + text.length > CHUNK_BYTES) await flush();
    part.push(text);
    size += text.length;
  }
  await flush();
}

/** Подстрока для ILIKE с экранированием % и _. */
export function likePattern(q: string | undefined): string | null {
  const t = q?.trim();
  return t ? `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
}

/**
 * Блокирует строку объекта, проверяет версию (если передана) и увеличивает её.
 * Любая правка досье/расследования повышает version — на этом держится оптимистичная блокировка.
 */
export async function lockAndBump(c: Tx, table: 'dossiers' | 'investigations', id: string, expected?: number) {
  mustUuid(id);
  const r = await c.query<{ version: number; owner_id: string }>(
    `SELECT version, owner_id FROM ${table} WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [id],
  );
  const row = r.rows[0] ?? notFound();
  if (expected !== undefined && row.version !== expected) throw new VersionConflict(row.version);
  await c.query(`UPDATE ${table} SET version = version + 1 WHERE id = $1`, [id]);
  return { ownerId: row.owner_id };
}

/** Объекты с тегами: таблица связей — <kind>_tags, колонка объекта — <kind>_id. */
/** Смена видимости в UPDATE: публичный режим выдаёт токен ссылки (включённый — оставляет прежний), остальные его стирают. */
export function setVisibilitySql(visibility: string, sets: string[], vals: unknown[]) {
  vals.push(visibility);
  sets.push(`visibility = $${vals.length}`);
  if (visibility !== 'public') return void sets.push('public_token = NULL');
  vals.push(newPublicToken());
  sets.push(`public_token = coalesce(public_token, $${vals.length})`);
}

/** Id живого объекта по токену публичной ссылки. */
export async function findPublicId(q: Q, table: 'dossiers' | 'investigations' | 'lists', token: string): Promise<string | null> {
  const r = await q.query<{ id: string }>(`SELECT id FROM ${table} WHERE public_token = $1 AND visibility = 'public' AND deleted_at IS NULL`, [token]);
  return r.rows[0]?.id ?? null;
}

export type TaggedKind = 'dossier' | 'investigation' | 'list';

/** Теги объекта как jsonb-массив Tag (в порядке position); obj — выражение с id досье/расследования. */
export function tagsJsonSql(kind: TaggedKind, obj: string): string {
  return `coalesce((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'ownerId', t.owner_id, 'text', x.text, 'color', t.color)
            ORDER BY ot.position, x.text)
          FROM ${kind}_tags ot JOIN tags t ON t.id = ot.tag_id JOIN tag_texts x ON x.id = t.text_id
          WHERE ot.${kind}_id = ${obj}), '[]'::jsonb)`;
}

/**
 * Условие «у объекта есть все теги из uuid[]-параметра tags» (теги словаря пользователя user; сравнение по тексту —
 * подходит и такой же тег, поставленный соавтором из своего словаря). Пустой массив — без фильтра.
 */
export function tagsFilterSql(kind: TaggedKind, obj: string, tags: string, user: string): string {
  return `NOT EXISTS (SELECT 1 FROM tags f WHERE f.id = ANY(${tags}::uuid[]) AND f.owner_id = ${user}
            AND NOT EXISTS (SELECT 1 FROM ${kind}_tags ot JOIN tags t ON t.id = ot.tag_id
                            WHERE ot.${kind}_id = ${obj} AND t.text_id = f.text_id))`;
}

/** Заменить теги объекта; несуществующие id тегов пропускаются, порядок — как в списке. */
export async function replaceTags(c: Tx, kind: TaggedKind, id: string, tagIds: string[]) {
  await c.query(`DELETE FROM ${kind}_tags WHERE ${kind}_id = $1`, [id]);
  const ids = tagIds.filter(isUuid);
  if (!ids.length) return;
  await c.query(
    `INSERT INTO ${kind}_tags (${kind}_id, tag_id, position)
     SELECT $1, t.id, o.ord FROM unnest($2::uuid[]) WITH ORDINALITY AS o(tag_id, ord)
     JOIN tags t ON t.id = o.tag_id
     ON CONFLICT DO NOTHING`,
    [id, ids],
  );
}

/** У пула запросы независимы. На одном клиенте pg требует дождаться предыдущего. */
export async function reads<T extends unknown[]>(db: Db, queries: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
  if (!('release' in db)) return Promise.all(queries.map((run) => run())) as Promise<T>;
  const results = [];
  for (const run of queries) results.push(await run());
  return results as T;
}
