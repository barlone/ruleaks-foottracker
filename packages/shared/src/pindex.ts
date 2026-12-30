import { z } from 'zod';
import { Id } from './domain.ts';
import type { ListRow } from './lists.ts';
import { listCellQuery } from './listSearch.ts';
import { tgCommentKey, type TgComment, type TgGroup } from './search.ts';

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
  return comments.filter(hasText).map((c) => ({ text: c.text, boost: boost.get(c.grp_id) ?? 0 }));
}

const hasText = (c: Pick<TgComment, 'text'>) => typeof c.text === 'string' && !!c.text.trim();

// ---------- Расчёт по найденным комментариям (меню «⋯» результата поиска в Telegram) ----------

/** Оценки, которые даёт модель одному тексту. */
export const PINDEX_CLASSES = [-3, -2, -1, 0, 1, 2, 3] as const;

/** Комментарий результата поиска в работе; key — tgCommentKey. */
export interface PindexSearchText extends PindexText { key: string }

export function pindexSearchTexts(comments: readonly TgComment[], groups: readonly TgGroup[]): PindexSearchText[] {
  const keys = comments.filter(hasText).map(tgCommentKey);
  return pindexTexts(comments, groups).map((x, i) => ({ ...x, key: keys[i]! }));
}

/** Готовый расчёт, хранится со снимком поиска. */
export interface SearchPindex {
  /** PIndex пользователя: сумма оценок с поправками групп. */
  sum: number;
  /** Комментариев с текстом и сколько из них модель оценила. */
  total: number;
  rated: number;
  /** tgCommentKey → оценка текста моделью, −3…3, без поправки группы; нет ключа — нет оценки. */
  marks: Record<string, number>;
}

export interface PindexSearchJobView {
  id: string;
  state: PindexJobView['state'];
  /** Поиск, комментарии которого оцениваются. */
  searchId: string;
  total: number;
  done: number;
  error: string | null;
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

// ---------- Расчёт по всему списку (операция «Расчёт PIndex») ----------

export const PindexListRequest = z.object({
  listId: Id,
  /** Колонка Telegram ID, по которой идёт расчёт, и колонка PIndex, в которую пишется итог. */
  tgColumnId: Id,
  columnId: Id,
  /** Пересчитать и строки, где PIndex уже есть; иначе они пропускаются. */
  recalc: z.boolean(),
});
export type PindexListRequest = z.infer<typeof PindexListRequest>;

/** Telegram ID ячейки для расчёта; '' — ячейка пуста, в ней ник или группа. */
export function pindexCellId(row: ListRow, tgColumnId: string): string {
  const id = listCellQuery(row, { id: tgColumnId, type: 'tgids' })?.value ?? '';
  return /^\d{5,15}$/.test(id) ? id : '';
}

/** Один расчёт: пользователь и строки списка с его ID — комментарии повторяющегося ID берутся и оцениваются один раз. */
export interface PindexListItem { tgid: string; rowIds: string[] }

/** Что считать: пользователи и сколько строк они займут; noId — строк без пригодного ID, filled — пропущено с готовым PIndex. */
export function pindexListPlan(rows: readonly ListRow[], req: Pick<PindexListRequest, 'tgColumnId' | 'columnId' | 'recalc'>): { items: PindexListItem[]; rows: number; noId: number; filled: number } {
  const byId = new Map<string, PindexListItem>();
  const out = { rows: 0, noId: 0, filled: 0 };
  for (const row of rows) {
    const tgid = pindexCellId(row, req.tgColumnId);
    if (!tgid) out.noId++;
    else if (!req.recalc && row.cells[req.columnId]) out.filled++;
    else {
      out.rows++;
      const item = byId.get(tgid);
      if (item) item.rowIds.push(row.id);
      else byId.set(tgid, { tgid, rowIds: [row.id] });
    }
  }
  return { items: [...byId.values()], ...out };
}

export interface PindexListJobView {
  id: string;
  state: PindexJobView['state'];
  listId: string;
  listTitle: string;
  columnId: string;
  recalc: boolean;
  /** Имя воркера, который считает сейчас; null — задание ждёт воркера или кончилось. */
  worker: string | null;
  /** Пользователей (разных Telegram ID) всего и обработано. */
  total: number;
  done: number;
  /** Строк, в которые записан PIndex. */
  written: number;
  /** Пользователей без комментариев: PIndex у них не пишется. */
  empty: number;
  /** Пользователей, которых посчитать не удалось; lastError — причина последнего сбоя. */
  errors: number;
  lastError: string | null;
  /** Пользователей, чьи строки изменили или удалили, пока шёл расчёт. */
  skipped: number;
  /** Пользователей, чьи комментарии шлюз отдал не все. */
  truncated: number;
  /** Комментарии пользователя, который оценивается сейчас; null — их ещё нет. */
  current: { done: number; total: number } | null;
  error: string | null;
}
