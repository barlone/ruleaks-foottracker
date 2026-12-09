import { z } from 'zod';

// Нативные токены API VK (раздел администратора «Настройки»): общие правила для сервера и страницы.

/** access_token VK: без пробелов; старые токены — 85 символов, новые (vk1.a.…) — около 200. */
export const VK_TOKEN_RE = /^[A-Za-z0-9._-]{20,512}$/;
export const VK_NOTE_MAX = 200;

/**
 * Токен из поля ввода: вставляют и сам токен, и адрес после входа (…#access_token=XXX&expires_in=0&user_id=1) —
 * из адреса берётся значение access_token. null — на токен не похоже.
 */
export function parseVkToken(input: string): string | null {
  const s = input.trim();
  const fromUrl = /[#?&]access_token=([^&\s]+)/.exec(s)?.[1];
  const token = fromUrl ?? s;
  return VK_TOKEN_RE.test(token) ? token : null;
}

/** Токен для показа: начало и конец. Целиком он браузеру не отдаётся. */
export function maskVkToken(token: string): string {
  return token.length > 16 ? `${token.slice(0, 6)}…${token.slice(-4)}` : '…';
}

/**
 * ok — действует; invalid — не действует (VK отказал в авторизации, страница заблокирована); captcha / validation —
 * VK требует капчу / валидацию пользователя: токен цел, но в работу не берётся, пока её не пройдут в VK;
 * error — проверить не удалось (о токене ничего не говорит).
 */
export const VkTokenState = z.enum(['ok', 'invalid', 'error', 'captcha', 'validation']);
export type VkTokenState = z.infer<typeof VkTokenState>;

/** Причины ошибки проверки на нашей стороне (не ответ VK) — в VkTokenView.checkError вместо текста VK. */
export const VK_CHECK_LOCAL = ['NET', 'TIMEOUT', 'PARSE'] as const;

/** Использование токена пулом с запуска сервера (в памяти процесса). */
export interface VkTokenUsage {
  requests: number;
  lastUsedAt: string | null;
  /** Пауза после «слишком много запросов в секунду» (код 6) — до какого времени. */
  pausedUntil: string | null;
  /** Методы, которые этим токеном пока не вызываются: флуд-контроль (код 9) или лимит метода (29). */
  holds: { method: string; until: string; code: number }[];
}

/** Строка таблицы токенов, как её видит администратор. */
export interface VkTokenView {
  id: string;
  tokenMask: string;
  note: string;
  enabled: boolean;
  checkState: VkTokenState | null;
  /** Код ошибки API VK, если отказ пришёл от VK. */
  checkCode: number | null;
  /** Текст VK (error_msg) либо NET / TIMEOUT / PARSE / «HTTP 502». */
  checkError: string | null;
  checkedAt: string | null;
  vkUserId: string | null;
  vkUserName: string | null;
  createdAt: string;
  updatedAt: string;
  usage: VkTokenUsage;
}
