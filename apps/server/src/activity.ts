import type { ActivityMark, ActivityRepo } from './ports.ts';

// Последняя активность пользователей (таблица user_activity): кто сейчас работает на сайте. Нужна, чтобы выбирать
// время обновления кода и предупреждать через бота-компаньона тех, кто в системе.
//
// Запросы отмечаются в памяти (noteActivity — вызывается на каждом запросе с сессией и ничего не ждёт), а в базу
// уходят пачкой раз в FLUSH_MS одним запросом: страница шлёт десятки запросов в секунду, опрос задания — каждую
// секунду, и запись на каждый была бы лишней нагрузкой. В памяти лежат только ещё не записанные отметки.
//
// В базу попадает только имя процедуры tRPC — никогда не вход запроса.

const FLUSH_MS = 10_000;

/**
 * Фоновые опросы открытой вкладки (ход заданий, списки с автообновлением) идут и без пользователя, а служебные
 * запросы оболочки (*.config, auth.*) сопровождают каждую загрузку страницы и ничего о работе не говорят: они
 * обновляют только «вкладка открыта» (seen_at), а не последнее действие.
 */
const POLL = /\.(job|current|currentList|currentSearch|searchMarks|recent|config)$|^(siteArchive|workers|trackings)\.list$|^trackings\.check$|^funstat\.|^admin\.activity$|^auth\./;

/** Фоновый или служебный запрос страницы, а не действие пользователя. */
export const isPollPath = (path: string) => POLL.test(path);

/** Имя процедуры приходит из адреса запроса: в базу — только похожее на имя. */
const NAME = /^[\w.]{1,100}$/;

let repo: ActivityRepo | null = null;
let log: (msg: string) => void = () => {};
let timer: NodeJS.Timeout | null = null;
let pending = new Map<string, ActivityMark>();
let failing = false;

/** repo = null (нет [project-db]) — активность не ведётся. */
export function startActivity(r: ActivityRepo | null, logger: (msg: string) => void) {
  repo = r;
  log = logger;
  if (!repo || timer) return;
  timer = setInterval(() => void flush(), FLUSH_MS);
  timer.unref();
}

/** Запрос пользователя к процедуре path. Не ждёт и не бросает. */
export function noteActivity(userId: string, path: string) {
  if (!repo) return;
  const now = new Date();
  const m = pending.get(userId) ?? { userId, seenAt: now, at: null, operation: null };
  m.seenAt = now;
  if (NAME.test(path) && !POLL.test(path)) {
    m.at = now;
    m.operation = path;
  }
  pending.set(userId, m);
}

/** Записать накопленное сейчас — перед чтением таблицы, чтобы она не отставала на FLUSH_MS. */
export async function flushActivity() {
  await flush();
}

async function flush() {
  if (!repo || !pending.size) return;
  const marks = [...pending.values()];
  pending = new Map();
  try {
    await repo.save(marks);
    failing = false;
  } catch (e) {
    // Отметки этой пачки теряются: следующий запрос пользователя даст новую. В журнал — один раз на череду отказов.
    if (!failing) log(`activity: не удалось записать активность пользователей: ${e instanceof Error ? e.message : String(e)}`);
    failing = true;
  }
}

/** Перед остановкой сервера: записать то, что накопилось. */
export async function stopActivity() {
  if (timer) clearInterval(timer);
  timer = null;
  await flush();
}
