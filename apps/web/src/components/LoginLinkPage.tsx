import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { trpc } from '../lib/trpc.ts';
import { errorText } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { Button, Spinner } from './ui.tsx';

// /login?tg=…&ts=…&n=…&sig=… — ссылка входа из бота. Страница показывает, под кем будет вход, и по кнопке один раз
// отдаёт параметры серверу (auth.loginWithLink). Без кнопки присланная кем-то ссылка молча ввела бы получателя в
// учётную запись отправителя, и всё, что он там заведёт, видел бы отправитель. После входа переходит в поиск, заменяя адрес в истории — ссылка одноразовая,
// хранить её в истории браузера незачем.

export function LoginLinkPage() {
  const params = useSearch({ from: '/login' });
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const login = trpc.auth.loginWithLink.useMutation({
    onSuccess: async () => {
      await utils.auth.me.invalidate();
      void navigate({ to: '/search', replace: true });
    },
    // Вход не удался — параметры ссылки (Telegram ID, имя) из адреса и истории браузера убираются так же.
    onError: (e) => {
      setFailed(errorText(e));
      void navigate({ to: '/login', search: {}, replace: true });
    },
  });
  const [failed, setFailed] = useState<string | null>(null);
  const complete = !!(params.tg && params.ts && params.n && params.sig);

  useEffect(() => {
    // Уже вошли (например, ссылку открыли второй раз) — просто в поиск.
    if (complete && me.data) void navigate({ to: '/search', replace: true });
  }, [complete, me.data, navigate]);
  const enter = () => login.mutate({ tg: params.tg!, ts: params.ts!, n: params.n!, sig: params.sig!, name: params.name, nick: params.nick });

  const problem = failed ?? (!complete ? t('В ссылке не хватает параметров — запросите в боте новую.') : login.error ? errorText(login.error) : null);

  return (
    <div className="bg-grid bg-glow relative flex min-h-full items-center justify-center px-6 py-12">
      <div className="relative z-10 w-full max-w-md animate-fade-up rounded-2xl border border-line bg-gradient-to-b from-mint/[0.05] to-mint/[0.01] p-8 text-center">
        <img src="/logo-ds.png" alt="" className="mx-auto mb-4 size-24 drop-shadow-[0_0_30px_rgb(var(--ft-mint-rgb)_/_0.25)]" />
        <h1 className="text-2xl font-extrabold tracking-tight">
          <span className="mr-2 align-baseline font-mono text-xs font-normal uppercase tracking-[0.22em] text-text">damn swamps</span>
          <span className="text-mint">Stalker</span>
        </h1>
        {problem ? (
          <>
            <p className="mt-4 font-mono text-sm text-danger">{problem}</p>
            <Link to="/search" className="mt-6 inline-block">
              <Button variant="primary">{t('На страницу входа')}</Button>
            </Link>
          </>
        ) : !me.isLoading && !me.data && !login.isPending && !login.isSuccess ? (
          <>
            <p className="mt-4 text-sm text-dim">{t('Вход в учётную запись')}</p>
            <p className="mt-1 break-words text-lg font-bold">{params.name || (params.nick ? `@${params.nick}` : params.tg)}</p>
            <p className="font-mono text-xs text-mute">{[params.name && params.nick && `@${params.nick}`, `Telegram ID ${params.tg}`].filter(Boolean).join(' · ')}</p>
            <Button variant="primary" className="mt-6" autoFocus onClick={enter}>{t('Войти')}</Button>
            <p className="mt-4 text-xs text-mute">{t('Если это не вы или ссылку прислал кто-то другой — закройте страницу.')}</p>
          </>
        ) : (
          <p className="mt-4 flex items-center justify-center gap-2 font-mono text-sm text-dim">
            <Spinner /> {t('Вход по ссылке из бота…')}
          </p>
        )}
      </div>
    </div>
  );
}
