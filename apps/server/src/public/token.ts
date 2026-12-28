import { randomBytes } from 'node:crypto';

/** Токен публичной ссылки: 192 случайных бита — не угадать и не перебрать. */
export const newPublicToken = () => randomBytes(24).toString('base64url');

/** Токен после смены видимости: включили публичный режим — новый, уже включён — прежний, выключили — нет. */
export const tokenFor = (visibility: string, current: string | null) => (visibility === 'public' ? current ?? newPublicToken() : null);
