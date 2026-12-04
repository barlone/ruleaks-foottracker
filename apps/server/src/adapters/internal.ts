import type { Access } from '@ft/shared';
import type { BotBridge, DevLoginTarget, LoginRequestStatus, UserAccessRepo } from '../ports.ts';
import { LoginRequestStore } from './login-requests.ts';

// [config] auth = internal: пользователи и токены — в базе сайта (users.token_id → tokens), их ведёт бот
// dsStalker-bot (привязка токена, ссылка входа). Доступ и токен шлюза читаются из базы сайта (UserAccessRepo).
//
// Вход — по подписанной ссылке из бота (adapters/login-link.ts). dev-вход по Telegram ID ([server] dev-login,
// только localhost): запросы входа живут в памяти сервера, пользователь должен уже быть в базе сайта.

export class InternalBridge implements BotBridge {
  readonly devLogin: 'tgid' | null;
  private logins = new LoginRequestStore();

  constructor(private access: UserAccessRepo, opts: { devLogin: boolean }) {
    this.devLogin = opts.devLogin ? 'tgid' : null;
  }

  getAccess(tgId: string): Promise<Access> {
    return this.access.getAccess(tgId);
  }

  getApiToken(tgId: string) {
    return this.access.getApiToken(tgId);
  }

  async createLoginRequest() {
    return this.logins.create();
  }

  async getLoginRequest(nonce: string): Promise<LoginRequestStatus> {
    return this.logins.get(nonce);
  }

  async consumeLoginRequest(nonce: string) {
    this.logins.consume(nonce);
  }

  async devConfirm(nonce: string, who: DevLoginTarget) {
    if (!this.devLogin) return { ok: false as const, error: 'Вход без бота выключен ([server] dev-login)' };
    if (!('tgId' in who)) return { ok: false as const, error: 'Укажите Telegram ID пользователя' };
    const tgId = who.tgId.trim();
    if (!(await this.access.hasUser(tgId))) return { ok: false as const, error: `Пользователь с Telegram ID ${tgId} не найден в базе сайта` };
    // Имя и ник не передаём (null): записанные в базе не затираются.
    const ok = this.logins.confirm(nonce, { tgId, displayName: null, username: null });
    return ok ? { ok: true as const } : { ok: false as const, error: 'Ссылка входа устарела, обновите страницу' };
  }
}
