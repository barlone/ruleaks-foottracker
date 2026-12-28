import { fillListEdits, funstatGapBig, newId, pindexCellId, type ListFillJobView, type ListFillRequest, type ListRow } from '@ft/shared';
import { errorLine } from '../alerting.ts';
import { can } from '../authz.ts';
import { config } from '../config.ts';
import { messagesCount } from '../funstat/counts.ts';
import { FunstatError } from '../funstat/pool.ts';
import { listFillNotification } from '../notify/task.ts';
import { GatewayError, TaskBusy, TaskLost, type Deps, type Task } from '../ports.ts';
import { abortTask, wakeTasks, type TaskHandler } from '../tasks/runner.ts';
import { abortable, pause } from './wait.ts';

// Операция «Заливка цветом по условию» с особым условием «Большая разница количества комментариев с FunStat»: для
// каждого Telegram ID колонки число комментариев в нашей базе (comments.summary шлюза, токеном владельца) сравнивается с
// числом сообщений в FunStat (пул токенов сайта, метод бесплатный); разница больше порога (funstatGapBig) — ячейки
// заливаются. Длительное задание, исполняет только сервер сайта: точка продолжения — следующий ID.
// Нет ответа шлюза или FunStat (после повторов) — задание останавливается на этой строке, её заливка не меняется;
// залитое раньше остаётся. Исключение — пользователь, закрывший свои данные в FunStat (403): ответа о нём не будет
// никогда, поэтому он пропускается и считается отдельно (hidden).

export const LIST_FILL_KIND = 'list-fill';

/** Отказ запустить: код для страницы (lib/errors.ts). */
export class ListFillRefused extends Error {}

/** Паузы перед повторами запроса, на который не ответили: одна потерянная связь не должна обрывать часы работы. */
export const FILL_RETRY = { pausesMs: [2_000, 5_000] };

const NO_RIGHTS = 'Доступ изменился — заливка остановлена';
const COLUMN_CHANGED = 'Колонку списка удалили или изменили — заливка остановлена';

type Params = ListFillRequest & { listTitle: string };
type Progress = Pick<ListFillJobView, 'total' | 'done' | 'matched' | 'filled' | 'hidden'>;
/** Пользователь: его строки и номер первой из них в списке (с 1). */
interface Item { tgid: string; pos: number; rowIds: string[] }

const ZERO: Progress = { total: 0, done: 0, matched: 0, filled: 0, hidden: 0 };
const progressOf = (task: Task): Progress => ({ ...ZERO, ...(task.progress as Partial<Progress> | null) });

function view(task: Task): ListFillJobView {
  const { listId, listTitle, color } = task.params as Params;
  return { id: task.id, state: task.state, listId, listTitle, color, ...progressOf(task), error: task.error };
}

function planOf(rows: readonly ListRow[], columnId: string): Item[] {
  const byId = new Map<string, Item>();
  rows.forEach((row, i) => {
    const tgid = pindexCellId(row, columnId);
    if (!tgid) return;
    const item = byId.get(tgid);
    if (item) item.rowIds.push(row.id);
    else byId.set(tgid, { tgid, pos: i + 1, rowIds: [row.id] });
  });
  return [...byId.values()];
}

/** Права и колонка сейчас; строка — почему продолжать нельзя. */
async function refusal(deps: Deps, userId: string, p: ListFillRequest): Promise<string | null> {
  const user = await deps.users.get(userId);
  const list = await deps.lists.head(p.listId);
  if (!user || !(await deps.bot.getAccess(user.tgId)).active || !list || !can(userId, 'edit', list)) return NO_RIGHTS;
  return list.columns.find((c) => c.id === p.columnId)?.type === 'tgids' ? null : COLUMN_CHANGED;
}

/** Почему FunStat не ответил — словами: итог задания показывается как есть. */
function funstatReason(e: unknown): string {
  if (!(e instanceof FunstatError)) return 'ошибка на сервере';
  if (e.code === 'API') return `отказ ${e.status}`;
  if (e.code === 'NO_TOKENS') return 'нет годных токенов';
  if (e.code === 'BUSY') return 'все токены заняты';
  if (e.code === 'NET') return 'нет связи';
  if (e.code === 'TIMEOUT') return 'время ожидания вышло';
  return 'непонятный ответ';
}

const isHidden = (e: unknown) => e instanceof FunstatError && e.code === 'API' && e.status === 403;

/** Запрос с повторами: 403 FunStat уже повторял его пул, отказ по существу повтор не изменит. */
async function ask(signal: AbortSignal, call: () => Promise<number>): Promise<number> {
  for (let i = 0; ; i++) {
    try {
      return await abortable(call(), signal);
    } catch (e) {
      const final = e instanceof FunstatError && (e.code === 'NO_TOKENS' || (e.code === 'API' && e.status !== null && e.status < 500));
      if (signal.aborted || final || i >= FILL_RETRY.pausesMs.length) throw e;
      await pause(FILL_RETRY.pausesMs[i]!, signal);
    }
  }
}

/** Заливает строки пользователя, где ID прежний; ответ — сколько ячеек сменило цвет или почему писать нельзя. */
function fill(deps: Deps, task: Task, item: Item): Promise<number | string> {
  const p = task.params as Params;
  return deps.atomic({ kind: 'lists', ids: [p.listId], userId: task.ownerId }, async (tx) => {
    if (!task.runner || !(await tx.tasks.hold(task.id, task.runner))) throw new TaskLost();
    const why = await refusal(tx, task.ownerId, p);
    if (why) return why;
    const rows: ListRow[] = [];
    for (const id of item.rowIds) {
      const row = await tx.lists.row(p.listId, id);
      if (row && pindexCellId(row, p.columnId) === item.tgid) rows.push(row);
    }
    const edits = fillListEdits(rows, p.columnId, p.color.toLowerCase());
    if (edits.length) await tx.lists.setCells(p.listId, edits);
    return edits.length;
  });
}

export function listFillTask(deps: Deps): TaskHandler {
  return {
    kind: LIST_FILL_KIND,
    notification: (task, end, lang) => listFillNotification(lang, end.state, end.progress as Progress, (task.params as Params).listId, config.siteUrl),
    async run(task, { signal, save }) {
      const p = task.params as Params;
      const v = progressOf(task);
      const failed = (error: string) => ({ state: 'failed' as const, error, progress: { ...v } });
      const items = (await deps.tasks.plan(task.id)) as Item[] | null;
      if (!Array.isArray(items)) return failed('План заливки не найден — запустите её заново');
      while (v.done < items.length) {
        if (signal.aborted) return { state: 'stopped', progress: { ...v } };
        const why = await refusal(deps, task.ownerId, p);
        if (why) return failed(why);
        const owner = await deps.users.get(task.ownerId);
        const token = owner && (await deps.bot.getApiToken(owner.tgId));
        if (!token) return failed('У аккаунта нет токена API — заливка остановлена');

        const item = items[v.done]!;
        const [ours, theirs] = await Promise.allSettled([
          ask(signal, () => deps.gateway.tgCommentCount(token, item.tgid)),
          ask(signal, () => messagesCount(deps.funstat, item.tgid)),
        ]);
        if (signal.aborted) return { state: 'stopped', progress: { ...v } };
        if (ours.status === 'rejected') {
          const known = ours.reason instanceof GatewayError;
          if (!known) console.error(`list-fill ${task.id}: ${errorLine(ours.reason)}`);
          return failed(`Заливка остановлена на строке ${item.pos}: нет ответа от шлюза — ${known ? (ours.reason as Error).message : 'ошибка на сервере'}`);
        }
        if (theirs.status === 'rejected' && isHidden(theirs.reason)) {
          v.hidden++;
        } else if (theirs.status === 'rejected') {
          console.warn(`list-fill ${task.id}: FunStat — ${errorLine(theirs.reason)}`);
          return failed(`Заливка остановлена на строке ${item.pos}: нет ответа от FunStat — ${funstatReason(theirs.reason)}`);
        } else if (funstatGapBig(ours.value, theirs.value)) {
          const filled = await fill(deps, task, item);
          if (typeof filled === 'string') return failed(filled);
          v.matched++;
          v.filled += filled;
        }
        v.done++;
        await save({ ...v });
      }
      return { state: 'done', progress: { ...v } };
    },
  };
}

export async function startListFill(deps: Deps, user: { id: string; tgId: string }, req: ListFillRequest): Promise<ListFillJobView> {
  const list = await deps.lists.get(req.listId);
  if (!list || !can(user.id, 'read', list)) throw new ListFillRefused('NOT_FOUND');
  if (!can(user.id, 'edit', list)) throw new ListFillRefused('NO_RIGHTS');
  if (await refusal(deps, user.id, req)) throw new ListFillRefused('LIST_FILL_COLUMN');
  if (!(await deps.funstat.available())) throw new ListFillRefused('FUNSTAT_NO_TOKENS');
  if (!(await deps.bot.getApiToken(user.tgId))) throw new ListFillRefused('NO_API_TOKEN');
  const items = planOf(list.rows, req.columnId);
  if (!items.length) throw new ListFillRefused('LIST_FILL_EMPTY');
  const params: Params = { ...req, listTitle: list.title };
  const task = await deps.tasks.create({
    id: newId(), kind: LIST_FILL_KIND, ownerId: user.id, params, plan: items, progress: { ...ZERO, total: items.length },
  }).catch((e: unknown) => {
    throw e instanceof TaskBusy ? new ListFillRefused('LIST_FILL_BUSY') : e;
  });
  wakeTasks();
  return view(task);
}

/** Последнее задание пользователя и есть ли токены FunStat для нового. */
export async function currentListFill(deps: Deps, userId: string): Promise<{ available: boolean; job: ListFillJobView | null }> {
  const [available, task] = await Promise.all([deps.funstat.available(), deps.tasks.latest(userId, LIST_FILL_KIND)]);
  return { available, job: task ? view(task) : null };
}

const mine = async (deps: Deps, id: string) => (await deps.tasks.get(id))?.kind === LIST_FILL_KIND;

/** Отмена: уже залитое остаётся. */
export async function cancelListFill(deps: Deps, userId: string, id: string): Promise<boolean> {
  if (!(await mine(deps, id))) return false;
  const r = await deps.tasks.cancel(id, userId);
  if (r === 'requested') abortTask(id);
  return r !== null;
}

export async function dismissListFill(deps: Deps, userId: string, id: string): Promise<boolean> {
  return (await mine(deps, id)) && deps.tasks.dismiss(id, userId);
}
