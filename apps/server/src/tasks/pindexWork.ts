import { z } from 'zod';

// Работа вида pindex — «оцени эти тексты комментариев»: её делает только внешний воркер dsStalkerWorker
// (executors/pindex.py) — адрес сервиса оценки задан в его настройках ([pindex] api-url), сайт его не знает. Подготовка
// текста для модели и порог уверенности — у воркера. Формы ниже — часть протокола /worker/v1: менять только вместе с ним.

export const PINDEX_CAPABILITY = 'pindex';

export interface PindexWork {
  texts: string[];
  /** После стольких сбоев подряд остальные тексты не отправляются (их ответ — null). */
  maxFails: number;
}

/** По ответу на текст, в том же порядке. class: null — оценки нет (текст короткий или модель не уверена). */
export const PindexResult = z.object({
  outcomes: z.array(z.union([
    z.null(),
    z.object({ ok: z.literal(true), class: z.number().int().min(-100).max(100).nullable() }),
    z.object({ ok: z.literal(false), error: z.string().max(2000) }),
  ])).max(200),
});
