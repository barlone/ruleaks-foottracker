import { GatewayError, type Deps } from '../ports.ts';
import { alert } from '../alerting.ts';
import { trackingsNotification } from '../notify/trackings.ts';
import { checkTrackings } from './changes.ts';

// Фоновая проверка отслеживаний: раз в WATCH_MS — у каждого пользователя с действующим токеном, открыт у него сайт
// или нет. О новом сообщает бот-компаньон. Пока у пользователя открыт раздел «Отслеживания», он видит изменения сам:
// страница проверяет их каждую минуту (pageChecked), и фоновая проверка его пропускает. Страница в фоновой вкладке
// не опрашивает — такой пользователь считается ушедшим.
//
// В соло-режимах бота нет (deps.notifier = null) — нет и проверки.

const WATCH_MS = 30 * 60_000;
/** Первая проверка — вскоре после запуска: иначе при частых перезапусках очередь до неё не доходила бы. */
const FIRST_MS = 60_000;
/** Страница опрашивает раз в минуту; запас — на медленный ответ шлюза. */
const ON_PAGE_MS = 150_000;
/** Отказов шлюза подряд, после которых он считается недоступным и проверка прекращается до следующего раза. */
const MAX_FAILS = 3;

/** На ком прошлая проверка прервалась: следующая начинается с того, кто за ним, — иначе до остальных очередь не дошла бы. */
let stoppedAt: string | null = null;

/** Коды шлюза, с которыми он не работает ни для кого: перегрузка, перезапуск, обслуживание или недоступность базы. */
const GATEWAY_DOWN = new Set(['4', '5', '6', '7', '503']);
/** Отказ именно этому пользователю (токен не принят, у токена нет прав): шлюз отвечает, остальных проверять можно. */
const refusedUser = (e: unknown) => e instanceof GatewayError && e.code !== undefined && !GATEWAY_DOWN.has(e.code);

const onPage = new Map<string, number>();

/** Страница «Отслеживания» пользователя спросила, что нового. */
export function pageChecked(userId: string) {
  onPage.set(userId, Date.now());
}

let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;
let stopped = false;

export function startTrackingWatch(deps: Deps, siteUrl: string, log: (msg: string) => void) {
  if (!deps.notifier || timer) return;
  const tick = () => {
    running = watchRound(deps, siteUrl, log, () => stopped)
      .catch((e: Error) => {
        log(`отслеживания: проверка не выполнена: ${e.message}`);
        alert('trackings:watch', `фоновая проверка отслеживаний не выполнена: ${e.message}`);
      })
      .then(() => {
        running = null;
        // Отсчёт — от конца проверки: долгая не накладывается на следующую.
        if (!stopped) timer = setTimeout(tick, WATCH_MS).unref();
      });
  };
  timer = setTimeout(tick, FIRST_MS).unref();
}

/** Остановка сервера: начатая проверка одного пользователя доводится до конца — изменение имени шлюз не повторит. */
export async function stopTrackingWatch() {
  stopped = true;
  if (timer) clearTimeout(timer);
  await running;
}

/** Одна проверка всех пользователей, по очереди. В журнал — только счётчики. */
export async function watchRound(deps: Deps, siteUrl: string, log: (msg: string) => void, stop: () => boolean = () => false) {
  for (const [id, at] of onPage) if (Date.now() - at > ON_PAGE_MS) onPage.delete(id);
  let fails = 0;
  let notified = 0;
  const users = await deps.users.withToken();
  const from = users.findIndex((u) => u.id === stoppedAt) + 1;
  stoppedAt = null;
  for (const { id, tgId } of [...users.slice(from), ...users.slice(0, from)]) {
    if (stop()) break;
    if (onPage.has(id)) continue;
    try {
      const token = await deps.bot.getApiToken(tgId);
      if (!token) continue;
      await checkTrackings(deps, id, token, async (fresh, user) => {
        await deps.notifier!.notify(id, trackingsNotification(user.settings.lang, fresh, siteUrl));
        notified++;
      });
      fails = 0;
    } catch (e) {
      // Отказ одному (токен отозван у шлюза, база сайта не ответила) не мешает проверить остальных.
      log(`отслеживания: проверка пользователя ${id}: ${e instanceof Error ? e.message : String(e)}`);
      if (!(e instanceof GatewayError)) alert('trackings:watch', `фоновая проверка отслеживаний: ${e instanceof Error ? e.message : String(e)}`);
      if (refusedUser(e)) {
        fails = 0;
        continue;
      }
      if (++fails >= MAX_FAILS) {
        stoppedAt = id;
        log('отслеживания: отказы подряд, проверка отложена до следующего раза');
        break;
      }
    }
  }
  if (notified) log(`отслеживания: уведомлений через бота — ${notified}`);
}
