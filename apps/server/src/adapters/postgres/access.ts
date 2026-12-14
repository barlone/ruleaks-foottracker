import type { Access } from '@ft/shared';
import type { UserAccessRepo } from '../../ports.ts';
import type { Db } from './db.ts';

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
    return r?.token && !r.disabled && (!r.valid_to || r.valid_to >= r.today) ? r.token : null;
  }

  async hasUser(tgId: string) {
    return (await this.row(tgId)) !== null;
  }
}
