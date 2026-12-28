import type { TgComment, TgGroup } from './search.ts';

// PIndex пользователя Telegram — как в d.s.Stalker для Windows (TDM.CalculatePIndex): каждый комментарий получает класс
// от модели (целое от -3 до 3), класс усиливается цветом группы, где он написан, оценки складываются — сумма и есть
// PIndex пользователя: целое со знаком, без предела. Классы
// даёт внешний воркер (работа вида pindex), остальное считает сайт (apps/server/src/search/pindex.ts).

/**
 * Насколько цвет группы усиливает оценку. Цвет — число BGR из базы комментариев (TColor): у красных групп усиливаются
 * положительные оценки, у зелёных — отрицательные; оценка другого знака и нулевая не меняются.
 */
const GROUP_BOOST: Readonly<Record<number, number>> = { 255: 2, 8421631: 1, 12639424: -1, 65280: -2 };

export const pindexGroupBoost = (color: number | undefined): number => GROUP_BOOST[color ?? -1] ?? 0;

/** Оценка комментария: класс модели (null — модель не уверена или текст короткий) с поправкой на группу. */
export function pindexScore(cls: number | null, boost: number): number {
  if (!cls) return 0;
  return Math.sign(cls) === Math.sign(boost) ? cls + boost : cls;
}

/** Комментарий в работе: текст и поправка его группы. */
export interface PindexText { text: string; boost: number }

/** Что оценивать из ответа comments.get. Комментарии без текста (фото, стикеры) не оцениваются. */
export function pindexTexts(comments: readonly Pick<TgComment, 'grp_id' | 'text'>[], groups: readonly Pick<TgGroup, 'grp_id' | 'color'>[]): PindexText[] {
  const boost = new Map(groups.map((g) => [g.grp_id, pindexGroupBoost(g.color)]));
  return comments.filter((c) => typeof c.text === 'string' && c.text.trim()).map((c) => ({ text: c.text, boost: boost.get(c.grp_id) ?? 0 }));
}

/** Расчёт PIndex для ячейки списка — для страницы. */
export interface PindexJobView {
  id: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  listId: string;
  rowId: string;
  /** Колонка PIndex, в которую пишется итог. */
  columnId: string;
  tgid: string;
  /** Комментариев с текстом, сколько обработано и сколько из них модель оценила. */
  total: number;
  done: number;
  rated: number;
  sum: number;
  /** Шлюз отдал не все комментарии. */
  truncated: boolean;
  /** Записанное в ячейку; null — ещё не записано. */
  value: string | null;
  error: string | null;
}

export const pindexActive = (job: Pick<PindexJobView, 'state'> | null | undefined): boolean => job?.state === 'queued' || job?.state === 'running';
