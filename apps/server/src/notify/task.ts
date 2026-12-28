import type { Lang } from '@ft/shared';
import type { BotNotification } from '../ports.ts';

// Уведомления через бота-компаньона об итоге длительного задания (исполнитель tasks/runner.ts ставит их в очередь
// вместе с итогом). Сообщение уходит на серверы Telegram, поэтому в нём только счётчики: ни названий списков, ни
// искомых значений, ни текста ошибки (в нём бывает ответ шлюза) — подробности на сайте по кнопке «Открыть».
// Язык — из настроек владельца (settings.lang), как интерфейс сайта.

interface ListSearchCounts {
  total: number;
  done: number;
  written: number;
}

// Тексты для Telegram (не интерфейс сайта, i18n-check код сервера не проверяет).
const LIST_SEARCH: Record<Lang, {
  done: string;
  failed: string;
  counts: (c: ListSearchCounts) => string;
  /** Где смотреть, когда кнопки нет ([telegram] site-url не задан). */
  where: string;
  open: string;
}> = {
  ru: {
    done: 'Поиск списком на сайте d.s. Stalker завершён.',
    failed: 'Поиск списком на сайте d.s. Stalker остановлен из-за ошибки. Причина — на странице поиска.',
    counts: (c) => `Обработано строк: ${c.done} из ${c.total}.\nЗаписано в список результатов: ${c.written}.`,
    where: 'Итог — на сайте: «Поиск по атрибутам» → «Поиск списком».',
    open: 'Открыть',
  },
  uk: {
    done: 'Пошук списком на сайті d.s. Stalker завершено.',
    failed: 'Пошук списком на сайті d.s. Stalker зупинено через помилку. Причина — на сторінці пошуку.',
    counts: (c) => `Опрацьовано рядків: ${c.done} із ${c.total}.\nЗаписано до списку результатів: ${c.written}.`,
    where: 'Підсумок — на сайті: «Пошук за атрибутами» → «Пошук списком».',
    open: 'Відкрити',
  },
  en: {
    done: 'The list search on d.s. Stalker has finished.',
    failed: 'The list search on d.s. Stalker stopped because of an error. The reason is on the search page.',
    counts: (c) => `Rows processed: ${c.done} of ${c.total}.\nWritten to the results list: ${c.written}.`,
    where: 'See the result on the site: «Attribute search» → «Search by list».',
    open: 'Open',
  },
};

/** Итог «Поиска списком»: завершён или остановлен ошибкой (отмена владельцем сообщения не требует). */
export function listSearchNotification(lang: Lang, state: 'done' | 'failed', counts: ListSearchCounts, siteUrl: string): BotNotification {
  const L = LIST_SEARCH[lang] ?? LIST_SEARCH.ru;
  const text = `${L[state]}\n${L.counts(counts)}`;
  if (!siteUrl) return { text: `${text}\n${L.where}` };
  return { text, button: { text: L.open, url: `${siteUrl}/search?tab=list` } };
}

const PINDEX_LIST: Record<Lang, { done: string; failed: string; counts: (c: { total: number; done: number; written: number }) => string; where: string }> = {
  ru: {
    done: 'Расчёт PIndex по списку на сайте d.s. Stalker завершён.',
    failed: 'Расчёт PIndex по списку на сайте d.s. Stalker остановлен из-за ошибки. Причина — на странице списка.',
    counts: (c) => `Обработано Telegram ID: ${c.done} из ${c.total}.\nЗаполнено строк: ${c.written}.`,
    where: 'Итог — на сайте: вкладка «Операции» списка.',
  },
  uk: {
    done: 'Розрахунок PIndex за списком на сайті d.s. Stalker завершено.',
    failed: 'Розрахунок PIndex за списком на сайті d.s. Stalker зупинено через помилку. Причина — на сторінці списку.',
    counts: (c) => `Опрацьовано Telegram ID: ${c.done} із ${c.total}.\nЗаповнено рядків: ${c.written}.`,
    where: 'Підсумок — на сайті: вкладка «Операції» списку.',
  },
  en: {
    done: 'The PIndex calculation for a list on d.s. Stalker has finished.',
    failed: 'The PIndex calculation for a list on d.s. Stalker stopped because of an error. The reason is on the list page.',
    counts: (c) => `Telegram IDs processed: ${c.done} of ${c.total}.\nRows filled: ${c.written}.`,
    where: 'See the result on the site: the «Operations» tab of the list.',
  },
};

/** Итог операции «Расчёт PIndex»: только счётчики, без названия списка. */
export function pindexListNotification(lang: Lang, state: 'done' | 'failed', counts: { total: number; done: number; written: number }, listId: string, siteUrl: string): BotNotification {
  const L = PINDEX_LIST[lang] ?? PINDEX_LIST.ru;
  const text = `${L[state]}\n${L.counts(counts)}`;
  if (!siteUrl) return { text: `${text}\n${L.where}` };
  return { text, button: { text: (LIST_SEARCH[lang] ?? LIST_SEARCH.ru).open, url: `${siteUrl}/lists/${listId}?tab=operations` } };
}

const LIST_FILL: Record<Lang, { done: string; failed: string; counts: (c: { total: number; done: number; filled: number }) => string; where: string }> = {
  ru: {
    done: 'Заливка списка по условию на сайте d.s. Stalker завершена.',
    failed: 'Заливка списка по условию на сайте d.s. Stalker остановлена. Причина — на странице списка.',
    counts: (c) => `Проверено Telegram ID: ${c.done} из ${c.total}.\nИзменён цвет ячеек: ${c.filled}.`,
    where: 'Итог — на сайте: вкладка «Операции» списка.',
  },
  uk: {
    done: 'Заливку списку за умовою на сайті d.s. Stalker завершено.',
    failed: 'Заливку списку за умовою на сайті d.s. Stalker зупинено. Причина — на сторінці списку.',
    counts: (c) => `Перевірено Telegram ID: ${c.done} із ${c.total}.\nЗмінено колір комірок: ${c.filled}.`,
    where: 'Підсумок — на сайті: вкладка «Операції» списку.',
  },
  en: {
    done: 'The conditional fill of a list on d.s. Stalker has finished.',
    failed: 'The conditional fill of a list on d.s. Stalker has stopped. The reason is on the list page.',
    counts: (c) => `Telegram IDs checked: ${c.done} of ${c.total}.\nCells recoloured: ${c.filled}.`,
    where: 'See the result on the site: the «Operations» tab of the list.',
  },
};

/** Итог заливки по особому условию: только счётчики, без названия списка. */
export function listFillNotification(lang: Lang, state: 'done' | 'failed', counts: { total: number; done: number; filled: number }, listId: string, siteUrl: string): BotNotification {
  const L = LIST_FILL[lang] ?? LIST_FILL.ru;
  const text = `${L[state]}\n${L.counts(counts)}`;
  if (!siteUrl) return { text: `${text}\n${L.where}` };
  return { text, button: { text: (LIST_SEARCH[lang] ?? LIST_SEARCH.ru).open, url: `${siteUrl}/lists/${listId}?tab=operations` } };
}
