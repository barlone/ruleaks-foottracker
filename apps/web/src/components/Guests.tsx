import { useState } from 'react';
import { Copy, RotateCw, X } from 'lucide-react';
import { GUEST_DAYS, GUEST_DEFAULT_DAYS, guestBotLink, type GuestKind } from '@ft/shared';
import { copyText } from '../lib/clipboard.ts';
import { errorText } from '../lib/errors.ts';
import { fmtDate } from '../lib/format.ts';
import { t, tn } from '../lib/i18n.ts';
import { toast } from '../lib/toast.ts';
import { trpc } from '../lib/trpc.ts';
import { Button, Field, Select, Tag } from './ui.tsx';

// Гости в окне «Доступ»: люди без учётной записи на сайте, которым объект открыт на просмотр по Telegram ID.

/** Telegram ID не нашёлся среди пользователей сайта: предложение открыть этому человеку гостевой доступ. */
export function GuestOffer({ kind, id, tgId, onDone }: { kind: GuestKind; id: string; tgId: string; onDone: () => void }) {
  const [days, setDays] = useState<number>(GUEST_DEFAULT_DAYS);
  const utils = trpc.useUtils();
  const grant = trpc.guests.grant.useMutation({
    onSuccess: () => {
      void utils.guests.list.invalidate({ kind, id });
      // Личный объект при выдаче доступа становится общим.
      void { dossier: utils.dossiers, investigation: utils.investigations, list: utils.lists }[kind].get.invalidate({ id });
      onDone();
    },
  });
  return (
    <div className="space-y-3 rounded-xl border border-line bg-mint/5 p-3">
      <p className="text-sm">
        {t('Пользователя с Telegram ID {id} на сайте нет. Ему можно открыть гостевой доступ: только просмотр и PDF, без учётной записи.', { id: tgId })}
      </p>
      <div className="flex items-end gap-2">
        <Field label={t('Срок')}>
          <Select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {GUEST_DAYS.map((d) => <option key={d} value={d}>{tn(d, '{n} день|{n} дня|{n} дней')}</option>)}
          </Select>
        </Field>
        <Button onClick={() => grant.mutate({ kind, id, target: tgId, days: days as (typeof GUEST_DAYS)[number] })} disabled={grant.isPending}>
          {t('Открыть гостевой доступ')}
        </Button>
      </div>
      {grant.error && <p className="text-xs text-danger">{errorText(grant.error)}</p>}
    </div>
  );
}

export function GuestList({ kind, id }: { kind: GuestKind; id: string }) {
  const utils = trpc.useUtils();
  const list = trpc.guests.list.useQuery({ kind, id });
  const refresh = () => void utils.guests.list.invalidate({ kind, id });
  const revoke = trpc.guests.revoke.useMutation({ onSuccess: refresh });
  const grant = trpc.guests.grant.useMutation({ onSuccess: refresh });
  const { bot, guests } = list.data ?? { bot: null, guests: [] };
  if (!bot || !guests.length) return null;
  const error = revoke.error ?? grant.error;
  return (
    <div className="space-y-1">
      <div className="font-mono text-[11px] uppercase tracking-wider text-mute">{t('Гости — только просмотр')}</div>
      {guests.map((g) => {
        const expired = Date.parse(g.expiresAt) <= Date.now();
        return (
          <div key={g.id} className="flex items-center justify-between gap-3 rounded-lg border border-line-soft px-3 py-2 text-sm">
            <span className="min-w-0">
              <span className="block break-words">{g.name && <><bdi>{g.name}</bdi> · </>}Telegram ID {g.tgId}</span>
              <span className="block text-xs text-mute">
                {g.openedAt ? t('последнее открытие: {date}', { date: fmtDate(g.openedAt, true) }) : t('ещё не открывали')}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <Tag tone={expired ? 'danger' : 'dim'}>{expired ? t('истёк') : t('до {date}', { date: fmtDate(g.expiresAt, true) })}</Tag>
              {expired
                ? <button type="button" title={t('Продлить на 7 дней')} disabled={grant.isPending} onClick={() => grant.mutate({ kind, id, target: g.tgId, days: GUEST_DEFAULT_DAYS })} className="cursor-pointer text-mute hover:text-mint"><RotateCw size={14} /></button>
                : (
                  <Button size="sm" title={t('Скопировать ссылку для гостя')} onClick={() => void copyText(guestBotLink(bot, g.code)).then((ok) => toast(ok ? t('Ссылка скопирована') : t('Не удалось скопировать'), ok ? undefined : 'error'))}>
                    <Copy size={13} /> {t('Ссылка')}
                  </Button>
                )}
              <button type="button" title={t('Закрыть доступ')} disabled={revoke.isPending} onClick={() => revoke.mutate({ kind, id, guestId: g.id })} className="cursor-pointer text-mute hover:text-danger"><X size={14} /></button>
            </span>
          </div>
        );
      })}
      {error && <p className="text-xs text-danger">{errorText(error)}</p>}
      <p className="text-xs text-mute">{t('Передайте гостю ссылку: она ведёт в бота, и откроет страницу только он — бот сверяет Telegram ID.')}</p>
    </div>
  );
}
