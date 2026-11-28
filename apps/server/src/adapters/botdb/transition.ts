import type { Access } from '@ft/shared';
import { alert } from '../../alerting.ts';
import type { BotBridge, DevLoginTarget, UserAccessRepo } from '../../ports.ts';
import type { BotDbBridge } from './bot.ts';

// Промежуточный этап отделения от бота ([bot-db] и [project-db] включены одновременно).
//
// Пользователи и токены уже живут в базе сайта (users / tokens), доступ и токен шлюза читаются оттуда.
// База бота остаётся источником: при каждом обновлении доступа (вход по ссылке бота — loadAccess(fresh),
// дальше раз в accessCacheMs на пользователя) запись пользователя бота и его токен переносятся в базу сайта.
// Так продление подписки в боте доходит до сайта. Если база бота недоступна или пользователя там нет,
// действует то, что уже перенесено.
//
// Вход по ссылке и dev-вход — как у BotDbBridge. Когда бот отключат, вместо этого моста будет мост только к базе
// сайта, а пользователей и токены будет вести новый бот.

export class TransitionBridge implements BotBridge {
  readonly devLogin: BotBridge['devLogin'];

  constructor(private bot: BotDbBridge, private local: UserAccessRepo, private log: (msg: string) => void) {
    this.devLogin = bot.devLogin;
  }

  private async sync(tgId: string) {
    let rec;
    try {
      rec = await this.bot.exportUser(tgId);
    } catch (e) {
      this.log(`[bot-db] перенос пользователя ${tgId}: ${(e as Error).message}`);
      alert('bot-db:sync', `БД бота: не удалось прочитать пользователя для переноса: ${(e as Error).message}`);
      return;
    }
    if (rec) await this.local.importFromBot(tgId, rec);
  }

  async getAccess(tgId: string): Promise<Access> {
    await this.sync(tgId);
    return this.local.getAccess(tgId);
  }

  getApiToken(tgId: string) {
    return this.local.getApiToken(tgId);
  }

  createLoginRequest() {
    return this.bot.createLoginRequest();
  }

  getLoginRequest(nonce: string) {
    return this.bot.getLoginRequest(nonce);
  }

  consumeLoginRequest(nonce: string) {
    return this.bot.consumeLoginRequest(nonce);
  }

  devConfirm(nonce: string, who: DevLoginTarget) {
    return this.bot.devConfirm(nonce, who);
  }
}
