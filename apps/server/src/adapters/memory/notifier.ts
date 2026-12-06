import type { BotNotification, UserNotifier } from '../../ports.ts';

/** Без [project-db] очереди бота нет: уведомление только пишется в журнал сервера. */
export class LogNotifier implements UserNotifier {
  constructor(private log: (msg: string) => void) {}

  async notify(userId: string, msg: BotNotification) {
    const button = msg.button ? ` [${msg.button.text} → ${msg.button.url}]` : '';
    this.log(`уведомление (имитация) для ${userId}: ${msg.text.replace(/\n/g, ' / ')}${button}`);
  }
}
