import { TRPCError } from '@trpc/server';
import { z } from 'zod';

/**
 * Отпечаток записи, какой её видел пользователь, открывая правку (@ft/shared stamp.ts). Необязателен: вкладка, открытая
 * до обновления сайта, его не присылает.
 */
export const Base = z.string().max(32).optional();

/** Запись с тех пор изменили или удалили — сохранение затёрло бы чужую правку. */
export function checkBase(base: string | undefined, current: string | undefined) {
  if (base !== undefined && base !== current) throw new TRPCError({ code: 'CONFLICT', message: 'ITEM_CHANGED' });
}
