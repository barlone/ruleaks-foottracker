import type { Access } from '@ft/shared';
import type { BotUserRecord, UserAccessRepo } from '../../ports.ts';
import { tx, type Db } from './db.ts';

// Доступ к сайту по базе сайта: users.token_id → tokens (миграция 20261128120000_users-tokens).
// Правило: токен есть, не отключён, valid_to пуст (бессрочно) или не раньше сегодняшнего дня по UTC (включительно).

const NO_TOKEN = 'Токен не установлен';
const DISABLED = 'Токен отключен администратором';

const TG_ID = /^\d{1,19}$/;

interface Row {
  token: string | null;
  disabled: boolean | null;
  valid_to: string | null;
  today: string;
}

/** Дата без времени → ISO-строка на полдень UTC: в любом поясе ±12 ч браузер покажет тот же день. */
const dayIso = (day: string) => `${day}T12:00:00.000Z`;
const ruDay = (day: string) => day.split('-').reverse().join('.');

export class PgUserAccess implements UserAccessRepo {
  constructor(private db: Db) {}

  private async row(tgId: string): Promise<Row | null> {
    if (!TG_ID.test(tgId)) return null;
    const r = await this.db.query<Row>(
      `SELECT t.token::text, t.disabled, to_char(t.valid_to, 'YYYY-MM-DD') AS valid_to,
              to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS today
       FROM users u LEFT JOIN tokens t ON t.row_id = u.token_id
       WHERE u.tg_id = $1`,
      [tgId],
    );
    return r.rows[0] ?? null;
  }

  async getAccess(tgId: string): Promise<Access> {
    const r = await this.row(tgId);
    if (!r || !r.token) return { active: false, unlimited: false, until: null, reason: NO_TOKEN };
    const until = r.valid_to ? dayIso(r.valid_to) : null;
    if (r.disabled) return { active: false, unlimited: !r.valid_to, until, reason: DISABLED };
    if (!r.valid_to) return { active: true, unlimited: true, until: null, reason: null };
    // Строки YYYY-MM-DD сравниваются как даты.
    if (r.valid_to < r.today) return { active: false, unlimited: false, until, reason: `Срок действия токена истёк ${ruDay(r.valid_to)}` };
    return { active: true, unlimited: false, until, reason: null };
  }

  /** Отключённый токен не отдаём — шлюз всё равно откажет. */
  async getApiToken(tgId: string) {
    const r = await this.row(tgId);
    return r?.token && !r.disabled ? r.token : null;
  }

  async getSiteToken(tgId: string) {
    return (await this.row(tgId))?.token ?? null;
  }

  /**
   * Перенос из базы бота не перетирает токен, привязанный уже на сайте (новым ботом): токен бота берётся, только если
   * на сайте токена нет, он тот же самый (тогда обновляются disabled / valid_to) или это `retired` — токен, который
   * прежний бот отключил. Отсутствие токена в базе бота токен сайта не снимает.
   */
  async importFromBot(tgId: string, rec: BotUserRecord, retired: string | null = null) {
    if (!TG_ID.test(tgId)) return;
    await tx(this.db, async (c) => {
      // Строка пользователя запирается: привязка токена ботом в это же время не потеряется.
      const user = await c.query<{ token_id: number | null }>(`SELECT token_id FROM users WHERE tg_id = $1 FOR UPDATE`, [tgId]);
      if (!user.rows[0]) return;
      const tokenRef = user.rows[0].token_id;
      const current = tokenRef === null
        ? null
        : (await c.query<{ token: string }>(`SELECT token::text FROM tokens WHERE row_id = $1`, [tokenRef])).rows[0]?.token ?? null;
      const t = rec.token;
      if (current && t?.token !== current && !(t && current === retired)) return;
      let tokenId: number | null = tokenRef;
      if (t) {
        // Обновляем только изменившееся: синхронизация идёт при каждом обновлении доступа (раз в минуту на пользователя).
        const up = await c.query<{ row_id: number }>(
          `INSERT INTO tokens (token, descr, disabled, created_at, valid_to) VALUES ($1, $2, $3, $4, $5::date)
           ON CONFLICT (token) DO UPDATE SET descr = excluded.descr, disabled = excluded.disabled, valid_to = excluded.valid_to
             WHERE (tokens.descr, tokens.disabled, tokens.valid_to) IS DISTINCT FROM (excluded.descr, excluded.disabled, excluded.valid_to)
           RETURNING row_id`,
          [t.token, t.descr, t.disabled, t.createdAt, t.validTo],
        );
        tokenId = up.rows[0]?.row_id
          ?? (await c.query<{ row_id: number }>(`SELECT row_id FROM tokens WHERE token = $1`, [t.token])).rows[0]!.row_id;
      }
      await c.query(
        `UPDATE users SET botadmin = $2, tester_level = $3, token_id = $4
         WHERE tg_id = $1
           AND (botadmin, tester_level, token_id) IS DISTINCT FROM ($2::boolean, $3::smallint, $4::integer)`,
        [tgId, rec.botadmin, rec.testerLevel, tokenId],
      );
    });
  }
}
