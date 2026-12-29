import { z } from 'zod';

/** Поля ссылки, которую подписывает бот: кто нажал (Telegram ID, имя, ник), когда, одноразовая строка и подпись. */
export const LoginLinkFields = z.object({
  tg: z.string().regex(/^\d{1,19}$/),
  ts: z.string().regex(/^\d{1,12}$/),
  n: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
  sig: z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().trim().max(256).optional(),
  nick: z.string().trim().max(64).regex(/^[A-Za-z0-9_]*$/).optional(),
});
