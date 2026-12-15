import { z } from 'zod';

// «Отслеживания»: шлюз следит за изменениями данных, интересных пользователю (сейчас — /tgcmnts/v1/trackings.*:
// комментарии, реакции и имя / ник / телефон пользователя Telegram). Отслеживания хранит шлюз, они принадлежат
// токену API. Времена — строки шлюза «ДД.ММ.ГГГГ ЧЧ:ММ:СС» по часам его базы, показываются как есть.

/** Сколько отслеживаний шлюз разрешает одному токену. */
export const TRACKINGS_MAX = 1000;

/** Telegram ID отслеживаемого пользователя. */
export const TrackedTgId = z.string().regex(/^[1-9]\d{0,14}$/);

/** Отслеживание пользователя Telegram. */
export interface TgTracking {
  tgid: string;
  createdAt: string;
  /** Приостановлено: изменения не записываются. */
  frozen: boolean;
  /** Подписчик бота уведомлений шлюза; null — шлюз не уведомляет (сайт его не задаёт). */
  notifyAlias: string | null;
  /** По какой момент данные забраны этим токеном (до первого просмотра — начало отслеживания). */
  commentsAt: string;
  likesAt: string;
}

/** Что изменилось после последнего просмотра: время последнего изменения; null — изменений нет. */
export interface TgTrackingChange {
  tgid: string;
  comments: string | null;
  likes: string | null;
  /** Имя, ник или телефон. */
  attrs: string | null;
}
