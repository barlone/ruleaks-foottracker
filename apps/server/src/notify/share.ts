import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { ShareTargetInput, parseShareTarget, type Lang, type ShareRole, type User } from '@ft/shared';
import { activeProcedure } from '../trpc.ts';
import { alert } from '../alerting.ts';
import { config } from '../config.ts';
import type { BotNotification, Deps } from '../ports.ts';

/**
 * Получатель доступа по полю «кому»: @username (известен сайту после первого входа) или прямой Telegram ID
 * (есть у каждого, кому бот привязал токен). Не разобрать — BAD_REQUEST BAD_SHARE_TARGET; нет такого — USER_NOT_FOUND.
 */
export async function findRecipient(deps: Deps, raw: string): Promise<Omit<User, 'access' | 'settings'>> {
  const target = parseShareTarget(raw);
  if (!target) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_SHARE_TARGET' });
  const u = target.kind === 'tgId' ? await deps.users.findByTgId(target.tgId) : await deps.users.findByUsername(target.username);
  if (!u) throw new TRPCError({ code: 'NOT_FOUND', message: target.kind === 'tgId' ? 'USER_NOT_FOUND_TG_ID' : 'USER_NOT_FOUND' });
  return u;
}

// В ответе нет настроек, подписки и полного Telegram ID из каталога.
export const resolveRecipient = activeProcedure.input(z.object({
  kind: z.enum(['dossier', 'investigation', 'list']), id: z.string().min(1).max(64), target: ShareTargetInput,
})).mutation(async ({ ctx, input }) => {
  const { deps, user } = ctx;
  const obj = input.kind === 'list' ? await deps.lists.head(input.id)
    : input.kind === 'dossier' ? (await deps.dossiers.heads([input.id], { noCovers: true }))[0]
    : await deps.investigations.get(input.id);
  if (!obj || obj.ownerId !== user.id) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
  const u = await findRecipient(deps, input.target);
  if (u.id === ctx.user.id) throw new TRPCError({ code: 'BAD_REQUEST', message: 'SELF_SHARE' });
  return { id: u.id, displayName: u.displayName, suffix: u.tgId.slice(-4) };
});

export async function confirmedRecipient(deps: Deps, raw: string, recipientId: string) {
  const user = await findRecipient(deps, raw);
  if (user.id !== recipientId) throw new TRPCError({ code: 'CONFLICT', message: 'RECIPIENT_CHANGED' });
  return user;
}

// Уведомление через бота-компаньона тому, с кем поделились досье, расследованием или списком.
// Сообщение уходит на серверы Telegram, поэтому в нём нет названия объекта (у досье это обычно ФИО из утечки) —
// только вид объекта, права и кто открыл доступ; сам объект — по кнопке «Открыть» ([telegram] site-url).
// Язык — из настроек получателя (settings.lang), как интерфейс сайта.

export type SharedKind = 'dossier' | 'investigation' | 'list';

const PATH: Record<SharedKind, string> = { dossier: '/dossiers/', investigation: '/investigations/', list: '/lists/' };

// Тексты для Telegram (не интерфейс сайта, i18n-check код сервера не проверяет).
const TEXTS: Record<Lang, {
  /** «доступ к …» */
  to: Record<SharedKind, string>;
  /** «права на …» */
  on: Record<SharedKind, string>;
  /** Раздел сайта, где объект виден получателю, — когда кнопки нет. */
  where: Record<SharedKind, string>;
  role: Record<ShareRole, string>;
  granted: (what: string, role: string, from: string) => string;
  changed: (what: string, role: string, from: string) => string;
  find: (section: string) => string;
  open: string;
}> = {
  ru: {
    to: { dossier: 'досье', investigation: 'расследованию', list: 'списку' },
    on: { dossier: 'досье', investigation: 'расследование', list: 'список' },
    where: { dossier: 'Досье', investigation: 'Расследования', list: 'Списки' },
    role: { viewer: 'чтение', editor: 'правка' },
    granted: (what, role, from) => `Вам открыт доступ к ${what} на сайте d.s. Stalker.\nПрава: ${role}.\nОт кого: ${from}.`,
    changed: (what, role, from) => `Изменены ваши права на ${what} на сайте d.s. Stalker: теперь ${role}.\nКто изменил: ${from}.`,
    find: (section) => `Найти можно на сайте в разделе «${section}» → «Доступные мне».`,
    open: 'Открыть',
  },
  uk: {
    to: { dossier: 'досьє', investigation: 'розслідування', list: 'списку' },
    on: { dossier: 'досьє', investigation: 'розслідування', list: 'список' },
    where: { dossier: 'Досьє', investigation: 'Розслідування', list: 'Списки' },
    role: { viewer: 'читання', editor: 'редагування' },
    granted: (what, role, from) => `Вам відкрито доступ до ${what} на сайті d.s. Stalker.\nПрава: ${role}.\nВід кого: ${from}.`,
    changed: (what, role, from) => `Змінено ваші права на ${what} на сайті d.s. Stalker: тепер ${role}.\nХто змінив: ${from}.`,
    find: (section) => `Знайти можна на сайті в розділі «${section}» → «Доступні мені».`,
    open: 'Відкрити',
  },
  en: {
    to: { dossier: 'a dossier', investigation: 'an investigation', list: 'a list' },
    on: { dossier: 'a dossier', investigation: 'an investigation', list: 'a list' },
    where: { dossier: 'Dossiers', investigation: 'Investigations', list: 'Lists' },
    role: { viewer: 'read', editor: 'edit' },
    granted: (what, role, from) => `You have been given access to ${what} on d.s. Stalker.\nRights: ${role}.\nFrom: ${from}.`,
    changed: (what, role, from) => `Your rights to ${what} on d.s. Stalker have changed: now ${role}.\nChanged by: ${from}.`,
    find: (section) => `You will find it on the site under «${section}» → «Shared with me».`,
    open: 'Open',
  },
};

export function shareNotification(
  lang: Lang, kind: SharedKind, id: string, role: ShareRole, prevRole: ShareRole | null,
  actor: Pick<User, 'displayName' | 'username'>, siteUrl: string,
): BotNotification {
  const L = TEXTS[lang] ?? TEXTS.ru;
  const from = actor.username ? `${actor.displayName} (@${actor.username})` : actor.displayName;
  const text = prevRole ? L.changed(L.on[kind], L.role[role], from) : L.granted(L.to[kind], L.role[role], from);
  if (!siteUrl) return { text: `${text}\n${L.find(L.where[kind])}` };
  return { text, button: { text: L.open, url: `${siteUrl}${PATH[kind]}${encodeURIComponent(id)}` } };
}

/**
 * Ставит уведомление в очередь бота после выдачи доступа. Повторная выдача тех же прав — без сообщения.
 * Ошибка очереди не отменяет выданный доступ: она только в журнале и в алерте.
 */
export async function notifyShared(
  ctx: { deps: Deps; user: User; req: { log: { warn: (o: object, msg: string) => void } } },
  kind: SharedKind, id: string, recipientId: string, role: ShareRole, prevRole: ShareRole | null,
): Promise<void> {
  const notifier = ctx.deps.notifier;
  if (!notifier || prevRole === role) return;
  try {
    const recipient = await ctx.deps.users.get(recipientId);
    if (!recipient) return;
    await notifier.notify(recipientId, shareNotification(recipient.settings.lang, kind, id, role, prevRole, ctx.user, config.siteUrl));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    ctx.req.log.warn({ err: e }, `уведомление о доступе не поставлено в очередь: ${msg}`);
    alert('notify:share', `уведомление о выданном доступе не поставлено в очередь бота: ${msg}`);
  }
}
