import { z } from 'zod';

// Кому выдаётся доступ к досье, расследованию или списку: @username Telegram или прямой Telegram ID.
// Ник Telegram не бывает из одних цифр (буквы, цифры, «_», начинается с буквы), поэтому строка из цифр — всегда ID.
// Ник сайт узнаёт при первом входе по ссылке бота; ID есть у каждого, кому бот привязал токен, — даже если тот
// ещё ни разу не заходил на сайт.

export type ShareTarget = { kind: 'username'; username: string } | { kind: 'tgId'; tgId: string };

/** Сырое поле ввода; разбирает parseShareTarget. */
export const ShareTargetInput = z.string().trim().min(1).max(128);

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{1,31}$/;
// Telegram ID пользователя — положительное число до 2^52.
const TG_ID_RE = /^\d{1,16}$/;

/** «@nick», «nick», «t.me/nick» → ник; «123456789» → Telegram ID; иначе null. */
export function parseShareTarget(raw: string): ShareTarget | null {
  let s = raw.trim();
  if (TG_ID_RE.test(s)) {
    const tgId = BigInt(s);
    return tgId > 0n && tgId < 2n ** 52n ? { kind: 'tgId', tgId: tgId.toString() } : null;
  }
  s = s.replace(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\//i, '').replace(/\/+$/, '').replace(/^@/, '');
  return USERNAME_RE.test(s) ? { kind: 'username', username: s } : null;
}
