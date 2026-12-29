import { errorCode, errorText } from '../lib/errors.ts';
import { GuestList, GuestOffer } from './Guests.tsx';
import { trpc } from '../lib/trpc.ts';
import { useState } from 'react';
import { ExternalLink, Globe, Lock, Users, X } from 'lucide-react';
import { parseShareTarget, publicPath, type Share } from '@ft/shared';
import { Button, CopyButton, Dialog, Field, Input, Select, Tag } from './ui.tsx';
import { t } from '../lib/i18n.ts';

export type Visibility = 'private' | 'shared' | 'public';

export function VisibilityTag({ v }: { v: Visibility }) {
  if (v === 'public') return <Tag tone="info"><Globe size={11} /> {t('публичное')}</Tag>;
  if (v === 'shared') return <Tag><Users size={11} /> {t('общее')}</Tag>;
  return <Tag tone="dim"><Lock size={11} /> {t('личное')}</Tag>;
}

/** Что ещё видно по публичной ссылке, кроме самого объекта. */
const PUBLIC_NOTE = {
  dossier: 'Связанные досье видны, только если они тоже публичные.',
  investigation: 'Досье из графа видны, только если они тоже публичные. Пользователи сайта видят расследование и в списке «Публичные».',
  list: '',
} as const;

/** Диалог доступа: общий для досье, расследований и списков. */
export function ShareDialog({
  id, kind, open, onOpenChange, visibility, shares, publicToken, onVisibility, onShare, onUnshare, error,
}: {
  id: string;
  kind: 'list' | 'dossier' | 'investigation';
  open: boolean;
  onOpenChange: (v: boolean) => void;
  visibility: Visibility;
  shares: Share[];
  /** Токен публичной ссылки — есть, пока видимость public. */
  publicToken: string | null;
  onVisibility: (v: Visibility) => void;
  /** target — @username или Telegram ID как ввёл пользователь (сервер разбирает parseShareTarget). */
  onShare: (target: string, recipientId: string, role: 'viewer' | 'editor') => void;
  onUnshare: (userId: string) => void;
  error?: string | null;
}) {
  const [target, setTarget] = useState('');
  const lookup = trpc.resolveRecipient.useMutation();
  const recipient = lookup.variables?.id === id && lookup.variables.target === target.trim() ? lookup.data : undefined;
  const bad = target.trim() !== '' && !parseShareTarget(target);
  const guests = trpc.guests.list.useQuery({ kind, id }, { enabled: open });
  // Такого Telegram ID на сайте нет — вместо отказа предлагается гостевой доступ (если он на сайте есть).
  const typed = parseShareTarget(target);
  const stranger = guests.data?.bot && typed?.kind === 'tgId' && errorCode(lookup.error) === 'USER_NOT_FOUND_TG_ID' ? typed.tgId : null;
  const [role, setRole] = useState<'viewer' | 'editor'>('viewer');
  const levels: { v: Visibility; icon: typeof Lock; title: string; text: string }[] = [
    { v: 'private', icon: Lock, title: t('Личное'), text: t('Видите только вы. Список доступа сохраняется, но не действует.') },
    { v: 'shared', icon: Users, title: t('Общее'), text: t('Видят исследователи из списка ниже — с правами чтения или правки.') },
    {
      v: 'public', icon: Globe, title: t('Публичное'),
      text: [t('Откроет любой в интернете по ссылке, без входа: только просмотр и экспорт в PDF.'), PUBLIC_NOTE[kind] && t(PUBLIC_NOTE[kind])].filter(Boolean).join(' '),
    },
  ];
  return (
    <Dialog open={open} onOpenChange={(value) => { lookup.reset(); setTarget(''); onOpenChange(value); }} title={t('Доступ')}>
      <div className="space-y-5">
        <div className="space-y-2">
          {levels.map(({ v, icon: Icon, title, text }) => (
            <button
              key={v}
              onClick={() => onVisibility(v)}
              className={`flex w-full cursor-pointer gap-3 rounded-xl border p-3 text-left transition ${visibility === v ? 'border-mint/60 bg-mint/10' : 'border-line-soft hover:border-line'}`}
            >
              <Icon size={18} className={`shrink-0 ${visibility === v ? 'text-mint' : 'text-mute'}`} />
              <span>
                <span className="block text-sm font-semibold">{title}</span>
                <span className="block text-xs text-dim">{text}</span>
              </span>
            </button>
          ))}
        </div>
        {visibility === 'public' && publicToken && <PublicLinkField url={`${window.location.origin}${publicPath(publicToken)}`} />}
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!target.trim() || bad) return;
            if (!recipient) {
              if (!lookup.isPending) lookup.mutate({ id, kind, target: target.trim() });
              return;
            }
            onShare(target.trim(), recipient.id, role);
            lookup.reset();
            setTarget('');
          }}
        >
          <Field label={t('Telegram @username или ID')}>
            <Input value={target} onChange={(e) => { lookup.reset(); setTarget(e.target.value); }} placeholder="@colleague / 123456789" />
          </Field>
          <Select value={role} onChange={(e) => setRole(e.target.value as 'viewer' | 'editor')}>
            <option value="viewer">{t('чтение')}</option>
            <option value="editor">{t('правка')}</option>
          </Select>
          <Button type="submit" disabled={bad || !target.trim() || lookup.isPending}>{recipient ? t('Подтвердить доступ') : t('Проверить получателя')}</Button>
        </form>
        {recipient && <p className="break-words text-sm" role="status">
          {t('Проверьте получателя')} <bdi>{recipient.displayName}</bdi> · Telegram ID …{recipient.suffix}
        </p>}
        {stranger && <GuestOffer key={stranger} kind={kind} id={id} tgId={stranger} onDone={() => { lookup.reset(); setTarget(''); }} />}
        {lookup.error && !stranger && <p className="text-xs text-danger">{errorText(lookup.error)}</p>}
        {bad && <div className="font-mono text-xs text-danger">{t('Укажите @username или Telegram ID (только цифры)')}</div>}
        {!bad && error && <div className="font-mono text-xs text-danger">{error}</div>}
        <div className="space-y-1">
          {shares.length === 0 && <div className="font-mono text-xs text-mute">{t('Ни с кем не поделено')}</div>}
          {shares.map((s) => (
            <div key={s.userId} className="flex items-center justify-between rounded-lg border border-line-soft px-3 py-2 text-sm">
              <span>{s.displayName}</span>
              <span className="flex items-center gap-2">
                <Tag tone={s.role === 'editor' ? 'mint' : 'dim'}>{s.role === 'editor' ? t('правка') : t('чтение')}</Tag>
                <button onClick={() => onUnshare(s.userId)} className="cursor-pointer text-mute hover:text-danger"><X size={14} /></button>
              </span>
            </div>
          ))}
        </div>
        <GuestList kind={kind} id={id} />
      </div>
    </Dialog>
  );
}

/** Публичная ссылка: скопировать, открыть. Живёт, пока включён публичный режим. */
function PublicLinkField({ url }: { url: string }) {
  return (
    <Field group label={t('Публичная ссылка')}>
      <div className="flex items-center gap-3">
        <Input readOnly value={url} onFocus={(e) => e.currentTarget.select()} aria-label={t('Публичная ссылка')} className="min-w-0 flex-1 font-mono text-xs!" />
        <CopyButton value={url} title={t('Скопировать ссылку')} />
        <a href={url} target="_blank" rel="noreferrer noopener" title={t('Открыть в новой вкладке')} className="text-mute transition hover:text-mint"><ExternalLink size={14} /></a>
      </div>
      <p className="mt-1.5 text-xs text-mute">{t('Чтобы закрыть доступ, выберите другой режим: эта ссылка перестанет работать, а при новом включении появится другая.')}</p>
    </Field>
  );
}
