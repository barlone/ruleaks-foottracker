import { isUuid } from '@ft/shared';
import type { BotNotification, UserNotifier } from '../../ports.ts';
import type { Db } from './db.ts';

/**
 * Уведомления через бота-компаньона dsStalker-bot: строка в bot_notifications (миграция
 * 20261128200000_bot-notifications) и NOTIFY bot_notifications. Одним запросом: NOTIFY уходит при фиксации вставки,
 * а пропущенный NOTIFY бот наверстает опросом таблицы.
 */
export class PgNotifier implements UserNotifier {
  constructor(private db: Db) {}

  async notify(userId: string, msg: BotNotification) {
    if (!isUuid(userId)) return;
    await this.db.query(
      `WITH n AS (
         INSERT INTO bot_notifications (user_id, text, button_text, button_url) VALUES ($1, $2, $3, $4) RETURNING id
       )
       SELECT pg_notify('bot_notifications', '') FROM n`,
      [userId, msg.text.slice(0, 4096), msg.button?.text.slice(0, 64) ?? null, msg.button?.url ?? null],
    );
  }
}
