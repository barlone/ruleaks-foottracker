import { randomBytes } from 'node:crypto';
import { ImportError, MAX_IMPORT_BYTES, MAX_TOTAL_BYTES, MAX_UNPACKED } from '../../export/read.ts';
import { IDLE_MS } from '../../export/uploads.ts';
import { parsePackage } from '../../export/parse.ts';
import { applyPackage, previewPackage } from '../../export/import.ts';
import type { Deps } from '../../ports.ts';
import { tx, type Db } from './db.ts';

type Receipt = Awaited<ReturnType<typeof applyPackage>>;
type Upload = { size: number; parts: number; versions: string | null; result: Receipt | null };
/** Не хватает места — уступают загрузки, к которым не обращались дольше IDLE_MS (export/uploads.ts). */
const IDLE = `expires_at < clock_timestamp() + interval '30 minutes' - interval '${IDLE_MS / 1000} seconds'`;
const EXPIRES = "clock_timestamp() + interval '30 minutes'";

/** В БД остаются исходные части FTX и версия плана. Пароль и расшифрованный пакет не сохраняются. */
export class PgUploads {
  constructor(private db: Db) {}

  async append(user: string, uploadId: string | undefined, chunk: Buffer) {
    if (!chunk.length || chunk.length > MAX_IMPORT_BYTES) throw new ImportError('BAD_FILE');
    return tx(this.db, async c => {
      // Один общий бюджет для всех пользователей, без повторной записи всего файла при добавлении части.
      await c.query("SELECT pg_advisory_xact_lock(hashtext('import_uploads'))");
      await c.query('DELETE FROM import_uploads WHERE expires_at <= now()');
      const id = uploadId ?? randomBytes(16).toString('base64url');
      if (!uploadId) {
        await c.query('DELETE FROM import_uploads WHERE user_id=$1', [user]);
        await c.query(`INSERT INTO import_uploads(id,user_id,expires_at) VALUES ($1,$2,${EXPIRES})`, [id, user]);
      }
      const row = (await c.query<Upload>(
        'SELECT * FROM import_uploads WHERE id=$1 AND user_id=$2 FOR UPDATE', [id, user])).rows[0];
      if (!row || row.versions || row.result) throw new ImportError('UPLOAD_EXPIRED');
      if (row.parts >= 1024) throw new ImportError('IMPORT_BUSY');
      if (row.size + chunk.length > MAX_IMPORT_BYTES) throw new ImportError('FILE_TOO_LARGE');
      const { rows } = await c.query('SELECT coalesce(sum(size),0) AS used FROM import_uploads');
      await this.makeRoom(c, id, Number(rows[0].used) + chunk.length - (MAX_TOTAL_BYTES - MAX_UNPACKED));
      await c.query('INSERT INTO import_chunks VALUES ($1,$2,$3)', [id, row.parts, chunk]);
      await c.query(`UPDATE import_uploads SET parts=parts+1, size=size+$2, expires_at=${EXPIRES} WHERE id=$1`, [id, chunk.length]);
      return id;
    });
  }

  /** over — сколько байт не хватает. Строку, которую сейчас завершает импорт, не ждём и не трогаем (SKIP LOCKED). */
  private async makeRoom(c: Db, keep: string, over: number) {
    if (over <= 0) return;
    const idle = await c.query<{ id: string; size: number }>(
      `SELECT id, size FROM import_uploads WHERE id <> $1 AND size > 0 AND ${IDLE} ORDER BY expires_at FOR UPDATE SKIP LOCKED`, [keep]);
    const drop: string[] = [];
    for (const r of idle.rows) {
      if (over <= 0) break;
      drop.push(r.id);
      over -= r.size;
    }
    if (over > 0) throw new ImportError('IMPORT_BUSY');
    await c.query('DELETE FROM import_uploads WHERE id = ANY($1::text[])', [drop]);
  }

  private async load(user: string, id: string) {
    // Проверка и запись большого файла идут минутами: обращение отмечается сразу, чтобы загрузку не сочли брошенной.
    await this.db.query(`UPDATE import_uploads SET expires_at=${EXPIRES} WHERE id=$1 AND user_id=$2 AND expires_at > clock_timestamp()`, [id, user]);
    // Один снимок на метаданные и содержимое, даже если в это время начата другая загрузка.
    const { rows } = await this.db.query<Upload & { data: Buffer | null }>(
      `SELECT u.parts, u.versions, u.result, c.data FROM import_uploads u
       LEFT JOIN import_chunks c ON c.upload_id=u.id
       WHERE u.id=$1 AND u.user_id=$2 AND u.expires_at > clock_timestamp() ORDER BY c.part`, [id, user]);
    const row = rows[0];
    if (!row) throw new ImportError('UPLOAD_EXPIRED');
    return { row, bytes: Buffer.concat(rows.flatMap(r => r.data ?? [])) };
  }

  async inspect(deps: Deps, user: string, id: string, password: string) {
    const { row, bytes } = await this.load(user, id);
    if (row.result) throw new ImportError('UPLOAD_EXPIRED');
    const plan = await previewPackage(deps, user, await parsePackage(bytes, password));
    const r = await this.db.query(
      `UPDATE import_uploads SET versions=$3, expires_at=${EXPIRES}
       WHERE id=$1 AND user_id=$2 AND parts=$4 AND result IS NULL AND expires_at > clock_timestamp()
         AND (versions IS NULL OR versions=$3)`, [id, user, plan.versions, row.parts]);
    if (!r.rowCount) throw new ImportError('UPLOAD_EXPIRED');
    return plan.preview;
  }

  async commit(deps: Deps, user: string, id: string, password: string) {
    const { row, bytes } = await this.load(user, id);
    if (row.result) return row.result;
    if (!row.versions) throw new ImportError('UPLOAD_EXPIRED');
    return applyPackage(deps, user, await parsePackage(bytes, password), { versions: row.versions }, id);
  }

  /** В той же транзакции, что и запись импортированных объектов. */
  async complete(user: string, id: string, versions: string, result: Receipt) {
    const r = await this.db.query(
      `UPDATE import_uploads SET result=$4, size=0, expires_at=${EXPIRES}
       WHERE id=$1 AND user_id=$2 AND versions=$3 AND result IS NULL AND expires_at > clock_timestamp()`,
      [id, user, versions, result]);
    if (!r.rowCount) throw new ImportError('UPLOAD_EXPIRED');
    await this.db.query('DELETE FROM import_chunks WHERE upload_id=$1', [id]);
  }
}
