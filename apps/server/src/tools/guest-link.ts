import { loadConfig } from '@ft/config';
import { GuestCode } from '@ft/shared';
import { makeGuestLink } from '../guest/link.ts';

// Одноразовая ссылка гостя, какую выдаёт бот, — для проверки гостевого доступа без бота:
//   npm run guest-link -- <код или ссылка t.me/…?start=g_<код>> <Telegram ID гостя> [имя] [@ник]
// Секрет, срок и адрес сайта — как у npm run login-link.

const cfg = loadConfig();
const [raw = '', tg = '', name, nick] = process.argv.slice(2);
const code = GuestCode.safeParse(raw.replace(/^.*start=g_/, ''));
if (!code.success || !/^\d{1,19}$/.test(tg)) {
  console.log('Укажите код и Telegram ID: npm run guest-link -- <код или ссылка в бота> 123456789 [имя] [@ник]');
  process.exit(2);
}
if (!cfg.telegram.loginSecret) {
  console.log('[telegram] login-secret не задан — гостевой доступ выключен');
  process.exit(2);
}
const site = process.env.FT_SITE_URL ?? `http://${cfg.server.host}:${cfg.server.port}`;
console.log(makeGuestLink(cfg.telegram.loginSecret, site, code.data, tg, { name, nick: nick?.replace(/^@/, '') }));
console.log(`Действительна ${cfg.telegram.loginLinkTtlMs / 1000} с, одноразовая.`);
