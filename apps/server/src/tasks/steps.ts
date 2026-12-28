import type { Lang } from '@ft/shared';
import type { BotNotification, Task } from '../ports.ts';
import type { TaskHandler } from './runner.ts';

// Задание, исполняемое по шагам. Сайт делит работу на шаги и применяет их результаты (свёртка, запись, ход), а сам
// шаг — «выполни эти запросы и верни ответы» — делает исполнитель: сервер сайта (exec) или внешний воркер
// (tasks/remote.ts отдаёт ему work и получает result). Так правила задания живут в одном месте, а воркеру нужно
// знать только вид работы (capability), а не вид задания.

/**
 * Шаг: номер (по порядку с нуля, он же ход задания) и работа для исполнителя — уходит воркеру как есть.
 * total — сколько шагов во всём задании: воркер показывает по нему процент; нет — заранее неизвестно.
 */
export interface StepUnit {
  seq: number;
  total?: number;
  work: unknown;
}

/** Задание не может идти дальше: оно завершается failed с этой причиной. */
export interface StepFailed {
  state: 'failed';
  error: string;
  progress: unknown;
}

/** Итог после шага: работа кончилась раньше плана (failed) или вместе с ним (done). */
export type StepEnd = StepFailed | { state: 'done'; progress: unknown };

/** Идущее задание: состояние между шагами. Создаётся при каждом захвате (open). */
export interface StepRun {
  /** Что нужно исполнителю на всё задание (для gateway — адрес шлюза, токен, интервалы). Уходит воркеру. */
  readonly context: unknown;
  /** Ход задания на сейчас (TaskRepo.beat / finish). */
  progress(): unknown;
  /** Следующий шаг; null — работа кончилась, задание done. */
  next(): StepUnit | null;
  authorize(): Promise<StepFailed | null>;
  /**
   * Применяет результат шага seq (того, что вернул next). null — идём дальше; итог — задание заканчивается.
   * Результат приходит и от воркера, поэтому проверяется как чужие данные.
   */
  apply(seq: number, result: unknown): Promise<StepEnd | null>;
}

export interface StepHandler {
  readonly kind: string;
  /** Что должен уметь исполнитель шага ('gateway' — запросы к шлюзу); воркер сообщает свои возможности. */
  readonly capability: string;
  /** Можно ли отдавать шаги воркерам (false — задание исполняет только сайт). */
  readonly remote: boolean;
  /** Готовит задание к исполнению с записанного хода; отказ — задание failed. */
  open(task: Task): Promise<StepRun | StepFailed>;
  /** Шаг на сервере сайта. null — прервано по signal. */
  exec(run: StepRun, unit: StepUnit, signal: AbortSignal): Promise<unknown | null>;
  notification?(task: Task, end: { state: 'done' | 'failed'; progress: unknown }, lang: Lang): BotNotification | null;
}

export const isStepRun = (v: StepRun | StepFailed): v is StepRun => 'next' in v;

/** Обработчик для исполнителя сайта (tasks/runner.ts): те же шаги, выполненные здесь же. */
export function stepTaskHandler(h: StepHandler): TaskHandler {
  return {
    kind: h.kind,
    notification: h.notification,
    async run(task, ctl) {
      const run = await h.open(task);
      if (!isStepRun(run)) return run;
      for (;;) {
        if (ctl.signal.aborted) return { state: 'stopped', progress: run.progress() };
        const denied = await run.authorize();
        if (denied) return denied;
        const unit = run.next();
        if (!unit) return { state: 'done', progress: run.progress() };
        const result = await h.exec(run, unit, ctl.signal);
        if (result === null) return { state: 'stopped', progress: run.progress() };
        const end = await run.apply(unit.seq, result);
        if (end) return end;
        // Точка продолжения: после перезапуска сервера задание пойдёт со следующего шага.
        await ctl.save(run.progress());
      }
    },
  };
}
