import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import type { ReactNode } from 'react';
import { KeyRound, Send } from 'lucide-react';
import { APP_VERSION } from '@ft/shared';
import { trpc } from '../lib/trpc.ts';
import { errorText } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { Button, Input, Spinner } from './ui.tsx';

// Вход зависит от [config] auth на сервере:
// internal — ссылка в бота, который присылает подписанную одноразовую ссылку входа (/login?…);
//            dev-вход на localhost — по Telegram ID пользователя из базы сайта или демо-учётке;
// password-sha256 — пароль единственного пользователя; none — страница входа не показывается.
// Кнопка быстрого dev-входа «Войти как …» берёт Telegram ID с сервера ([config] dev-quick-login-tg-id):
// в сборке сайта чужого ID нет.

export function LoginPage() {
  const mode = trpc.auth.mode.useQuery();
  if (mode.isLoading) {
    return (
      <div className="grid h-full place-items-center">
        <Spinner className="size-6" />
      </div>
    );
  }
  return mode.data === 'password-sha256' ? <PasswordLogin /> : <BotLogin />;
}

function LoginFrame({ footer, children }: { footer?: string; children: ReactNode }) {
  return (
    <div className="bg-grid bg-glow relative flex min-h-full items-center justify-center px-6 py-12">
      <div className="relative z-10 w-full max-w-[760px] animate-fade-up">
        <div className="mb-9 flex flex-col items-center text-center">
          <img src="/logo-ds.png" alt="" className="mb-4 size-32 drop-shadow-[0_0_40px_rgb(var(--ft-mint-rgb)_/_0.25)]" />
          <h1 className="text-4xl font-extrabold tracking-tight">
            <span className="mr-2 align-baseline font-mono text-sm font-normal uppercase tracking-[0.22em] text-text">damn swamps</span>
            <span className="text-mint">Stalker</span>
          </h1>
          <p className="mt-3 font-mono text-sm uppercase tracking-[0.22em] text-mint/95">
            {t('humint · досье · расследования')}<span className="animate-blink">_</span>
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-gradient-to-b from-mint/[0.05] to-mint/[0.01] p-8">{children}</div>

        <div className="mt-8 border-t border-line pt-5 text-center font-mono tracking-wide">
          {footer && <p className="mb-2 text-xs text-mute">{footer}</p>}
          <p className="text-[11px] text-mute/60">v{APP_VERSION}</p>
        </div>
      </div>
    </div>
  );
}

function PasswordLogin() {
  const utils = trpc.useUtils();
  const [password, setPassword] = useState('');
  const login = trpc.auth.password.useMutation({ onSuccess: () => utils.auth.me.invalidate() });

  return (
    <LoginFrame footer={t('Персональный режим: один пользователь')}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (password) login.mutate({ password });
        }}
      >
        <h2 className="label-mono mb-4 flex items-center justify-center gap-2.5">
          <span className="size-1.5 rounded-full bg-mint shadow-[0_0_10px_var(--color-mint)]" />
          {t('Вход по паролю')}
        </h2>
        <div className="flex justify-center gap-2">
          <Input
            type="password"
            autoFocus
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('Пароль')}
            className="max-w-sm"
          />
          <Button type="submit" variant="primary" disabled={!password || login.isPending}>
            {login.isPending ? <Spinner /> : <KeyRound size={16} />} {t('Войти')}
          </Button>
        </div>
        {login.error && <div className="mt-3 text-center font-mono text-xs text-danger">{errorText(login.error)}</div>}
      </form>
    </LoginFrame>
  );
}

function BotLogin() {
  const utils = trpc.useUtils();
  const botLink = trpc.auth.botLink.useQuery();
  const devLogin = trpc.auth.devLogin.useQuery();
  // Вход идёт по одноразовой ссылке из бота, часто в другой вкладке того же браузера: опрашиваем сессию,
  // чтобы и эта страница сама открыла сайт, как только cookie появится.
  trpc.auth.me.useQuery(undefined, { refetchInterval: 3000, refetchIntervalInBackground: true });

  // dev-вход: запрос входа (nonce), который подтверждает devConfirm вместо бота.
  const start = trpc.auth.start.useMutation();
  const [tgId, setTgId] = useState('');
  const devConfirm = trpc.auth.devConfirm.useMutation();
  const nonce = start.data?.nonce;
  const dev = !!devLogin.data?.mode;

  // Один запрос входа: сервер привязывает nonce к cookie браузера, и второй запрос
  // (StrictMode вызывает эффект дважды) перебил бы cookie первого — опрос статуса получал бы «expired».
  const started = useRef(false);
  useEffect(() => {
    if (!dev || started.current) return;
    started.current = true;
    start.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dev]);

  const status = trpc.auth.status.useQuery(
    { nonce: nonce ?? '' },
    { enabled: !!nonce, refetchInterval: 1500, refetchIntervalInBackground: true, gcTime: 0 },
  );

  useEffect(() => {
    if (status.data?.status === 'confirmed') void utils.auth.me.invalidate();
    // Запрос устарел (5 минут) — тихо заводим новый.
    if (status.data?.status === 'expired' && !start.isPending) start.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.data?.status, utils]);

  const link = botLink.data;

  return (
    <LoginFrame>
      <div className="grid items-center gap-8 md:grid-cols-[1fr_auto]">
        <div>
          <h2 className="label-mono mb-3 flex items-center gap-2.5">
            <span className="size-1.5 rounded-full bg-mint shadow-[0_0_10px_var(--color-mint)]" />
            {t('Вход через Telegram-бот')}
          </h2>
          <ol className="space-y-2 text-dim">
            <li>
              <span className="font-mono text-mint">01</span> {t('Нажмите кнопку или отсканируйте QR-код')}
              <div className="mt-3 mb-4">
                {link ? (
                  <a href={link} target="_blank" rel="noreferrer">
                    <Button variant="primary" size="lg">
                      <Send size={22} /> {t('Перейти в бот для авторизации')}
                    </Button>
                  </a>
                ) : (
                  <Spinner />
                )}
              </div>
            </li>
            <li><span className="font-mono text-mint">02</span> {t('Нажмите в боте кнопку генерации ссылки авторизации и перейдите по ней')}</li>
            <li><span className="font-mono text-mint">03</span> {t('Вход под вашей учетной записью будет выполнен автоматически')}</li>
          </ol>
        </div>
        {link && (
          <div className="rounded-xl border border-line bg-bg p-3">
            <QRCodeSVG value={link} size={168} bgColor="var(--color-bg)" fgColor="var(--color-mint)" level="M" />
          </div>
        )}
      </div>

      {devLogin.data?.mode === 'profiles' && nonce && (
        <div className="mt-8 border-t border-dashed border-line pt-5">
          <div className="mb-3 font-mono text-[11px] uppercase tracking-widest text-warn">{t('dev · имитация подтверждения ботом')}</div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={devConfirm.isPending} onClick={() => devConfirm.mutate({ nonce, profile: 'active' })}>{t('Следопыт (подписка)')}</Button>
            <Button size="sm" disabled={devConfirm.isPending} onClick={() => devConfirm.mutate({ nonce, profile: 'colleague' })}>{t('Коллега (безлимит)')}</Button>
            <Button size="sm" variant="danger" disabled={devConfirm.isPending} onClick={() => devConfirm.mutate({ nonce, profile: 'expired' })}>{t('Без подписки')}</Button>
          </div>
        </div>
      )}

      {/* dev-вход без бота: как существующий пользователь из базы сайта. */}
      {devLogin.data?.mode === 'tgid' && nonce && (
        <form
          className="mt-8 border-t border-dashed border-line pt-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (tgId.trim()) devConfirm.mutate({ nonce, tgId: tgId.trim() });
          }}
        >
          <div className="mb-1 font-mono text-[11px] uppercase tracking-widest text-warn">{t('dev · вход по Telegram ID пользователя')}</div>
          <p className="mb-3 text-xs text-mute">{t('Доступ и токен API берутся из базы сайта. Доступно только при запуске на localhost.')}</p>
          <div className="flex gap-2">
            <Input value={tgId} onChange={(e) => setTgId(e.target.value)} placeholder="Telegram ID (chat_id)" inputMode="numeric" className="max-w-xs font-mono" />
            <Button type="submit" disabled={!tgId.trim() || devConfirm.isPending}>{t('Войти')}</Button>
            {devLogin.data.quickTgId && (
              <Button
                type="button"
                variant="primary"
                disabled={devConfirm.isPending}
                onClick={() => devConfirm.mutate({ nonce, tgId: devLogin.data!.quickTgId! })}
              >
                {t('Войти как {id}', { id: devLogin.data.quickTgId })}
              </Button>
            )}
          </div>
          {devConfirm.error && <div className="mt-2 font-mono text-xs text-danger">{errorText(devConfirm.error)}</div>}
        </form>
      )}
    </LoginFrame>
  );
}
