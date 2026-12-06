import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { trpc } from '../lib/trpc.ts';
import { toast } from '../lib/toast.ts';
import { errorText } from '../lib/errors.ts';
import { ago } from '../lib/format.ts';
import { locale, t } from '../lib/i18n.ts';
import { Button, ConfirmDeleteBtn, CopyButton, Dialog, Empty, Segmented, Spinner, Tag, WarnNote } from './ui.tsx';

// Окно «Воркеры» (из окна пользователя): привязанные службы dsStalkerWorker, привязка новой по одноразовому коду
// и отзыв привязки. Раздел есть, только когда воркеры включены на сервере (workers.config не null).

type Kind = 'own' | 'shared';

/** Команда привязки для машины воркера: адрес сайта — тот, с которого открыта страница. */
const pairCommand = (code: string) => `python -m dsstalker_worker pair --site ${window.location.origin} --code ${code}`;

export function WorkersDialog({ open, onClose, canShare, canPair }: {
  open: boolean;
  onClose: () => void;
  /** Администратор: видит общие воркеры и может привязать общий. */
  canShare: boolean;
  /** Действует ли доступ: без него код привязки не выдаётся. */
  canPair: boolean;
}) {
  const utils = trpc.useUtils();
  // Пока окно открыто, список обновляется сам: привязанный воркер появляется, «на связи» меняется.
  const list = trpc.workers.list.useQuery(undefined, { enabled: open, refetchInterval: open ? 5000 : false });
  const [kind, setKind] = useState<Kind>('own');
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  /** Воркеры, что были в списке на момент выдачи кода: новый среди них — привязавшийся. */
  const known = useRef<Set<string>>(new Set());

  const pair = trpc.workers.pair.useMutation({
    onSuccess: (p) => {
      known.current = new Set((list.data ?? []).map((w) => w.id));
      setPairing(p);
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const revoke = trpc.workers.revoke.useMutation({
    onSuccess: () => utils.workers.list.invalidate(),
    onError: (e) => toast(errorText(e), 'error'),
  });

  useEffect(() => {
    if (!open) setPairing(null);
  }, [open]);

  // Код использован — воркер появился в списке: код больше не нужен.
  useEffect(() => {
    if (!pairing || !list.data) return;
    const fresh = list.data.find((w) => !known.current.has(w.id));
    if (!fresh) return;
    setPairing(null);
    toast(t('Воркер «{name}» привязан', { name: fresh.name }));
  }, [pairing, list.data]);

  // Код истёк — убрать его с экрана.
  useEffect(() => {
    if (!pairing) return;
    const timer = setTimeout(() => setPairing(null), Math.max(0, new Date(pairing.expiresAt).getTime() - Date.now()));
    return () => clearTimeout(timer);
  }, [pairing]);

  const workers = list.data ?? [];
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()} title={t('Воркеры')} width="max-w-2xl">
      <p className="mb-4 text-sm text-dim">
        {t('Воркер — служба dsStalkerWorker на вашем компьютере или сервере. Пока она на связи, длительные задания (поиск списком) исполняет она, а не сервер сайта. Без воркера всё работает как прежде.')}
      </p>

      {list.isLoading ? (
        <div className="grid place-items-center py-6"><Spinner /></div>
      ) : workers.length === 0 ? (
        <Empty>{t('Воркеров пока нет')}</Empty>
      ) : (
        <ul className="space-y-2">
          {workers.map((w) => (
            <li key={w.id} className="group flex items-start gap-3 rounded-lg border border-line px-3 py-2.5">
              <span className={w.online ? 'mt-0.5 text-mint' : 'mt-0.5 text-mute'} title={w.online ? t('на связи') : t('не на связи')}>
                {w.online ? '●' : '○'}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-semibold">{w.name}</span>
                  {w.shared && <Tag tone="info">{t('общий')}</Tag>}
                </div>
                <div className="mt-1 font-mono text-[11px] text-mute">
                  {[
                    w.online ? t('на связи') : w.lastSeenAt ? t('был на связи {when}', { when: ago(w.lastSeenAt) }) : t('ещё не подключался'),
                    w.platform ?? '',
                    w.version ? t('версия {v}', { v: w.version }) : '',
                    w.capabilities.length ? t('слотов: {n}', { n: w.slots }) : '',
                  ].filter(Boolean).join(' · ')}
                </div>
              </div>
              <ConfirmDeleteBtn className="mt-1" title={t('Отозвать привязку')} onConfirm={() => revoke.mutate({ id: w.id })} />
            </li>
          ))}
        </ul>
      )}

      <div className="mt-5 border-t border-line pt-4">
        {pairing ? (
          <div className="space-y-3">
            <div>
              <div className="mb-1 font-mono text-[11px] uppercase tracking-widest text-dim">
                {t('Код привязки · действует до {time}', { time: new Date(pairing.expiresAt).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) })}
              </div>
              <div className="flex items-center gap-3">
                <span className="select-all font-mono text-xl tracking-widest text-mint">{pairing.code}</span>
                <CopyButton value={pairing.code} />
              </div>
            </div>
            <div>
              <div className="mb-1 font-mono text-[11px] uppercase tracking-widest text-dim">{t('Выполните в папке воркера')}</div>
              <div className="flex items-start gap-3 rounded-md border border-line bg-bg-soft px-3 py-2">
                <code className="min-w-0 flex-1 select-all break-all font-mono text-xs text-text">{pairCommand(pairing.code)}</code>
                <CopyButton value={pairCommand(pairing.code)} />
              </div>
            </div>
            <p className="text-xs text-mute">{t('Код одноразовый. Как только воркер привяжется, он появится в списке выше.')}</p>
          </div>
        ) : !canPair ? (
          <WarnNote>{t('Привязать воркер можно только при действующем доступе')}</WarnNote>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              {canShare && (
                <Segmented<Kind>
                  value={kind}
                  onChange={setKind}
                  options={[{ value: 'own', label: t('Личный') }, { value: 'shared', label: t('Общий') }]}
                />
              )}
              <Button variant="primary" size="sm" onClick={() => pair.mutate({ shared: canShare && kind === 'shared' })} disabled={pair.isPending}>
                <Plus size={14} /> {t('Привязать воркер')}
              </Button>
            </div>
            <p className="text-xs text-mute">
              {canShare && kind === 'shared'
                ? t('Общий воркер исполняет задания всех пользователей сайта — через него проходят их токены API. Ставьте его только на сервер, которому доверяете.')
                : t('Личный воркер исполняет только ваши задания. Вместе с заданием он получает ваш токен API и держит его только в памяти.')}
            </p>
          </div>
        )}
      </div>
    </Dialog>
  );
}
