import { useState } from 'react';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Send } from 'lucide-react';
import { guestBotLink } from '@ft/shared';
import { Button, Spinner } from '../../components/ui.tsx';
import { errorCode, errorText } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';
import { useRunOnMount } from '../search/job.ts';
import { ObjectPage } from './ObjectPage.tsx';
import { onPdf, readerQuery } from './reader.ts';

// Страница гостя (/g/<код>): объект открыт одному человеку по его Telegram ID. Кнопка в боте приводит сюда с
// одноразовыми подписанными параметрами: они один раз уходят серверу и сразу убираются из адреса и истории. Дальше
// страницу открывает cookie этого браузера; без неё (другой браузер, другой человек, прошли сутки) — снова через бота.

export function GuestPage() {
  const { code } = useParams({ from: '/g/$code' });
  const { tg, ts, n, sig, name, nick } = useSearch({ from: '/g/$code' });
  const navigate = useNavigate({ from: '/g/$code' });
  const [signed] = useState(() => (tg && ts && n && sig ? { tg, ts, n, sig, name, nick } : null));
  const open = trpc.guest.open.useMutation({
    onSettled: () => void navigate({ search: {}, replace: true }),
  });
  useRunOnMount(() => open.mutate({ code, ...signed! }), !!signed, true);
  const entered = !signed || open.isSuccess || open.isError;
  // Ссылка уже использована, но сеанс в этом браузере ещё жив (кнопку нажали второй раз) — страница открывается.
  const q = trpc.guest.get.useQuery({ code }, { ...readerQuery, enabled: entered });
  const pdf = trpc.guest.exportPdf.useMutation(onPdf);

  if (q.data) return <ObjectPage page={q.data} pdf={{ run: () => pdf.mutate({ code }), busy: pdf.isPending }} />;
  if (!q.error) return <div className="grid h-full place-items-center"><Spinner className="size-6" /></div>;
  const failed = errorCode(q.error) === 'GUEST_SESSION' && open.error ? open.error : q.error;
  return <Closed code={code} text={errorText(failed)} />;
}

function Closed({ code, text }: { code: string; text: string }) {
  const bot = trpc.auth.botUsername.useQuery();
  return (
    <div className="bg-glow grid h-full place-items-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-line bg-panel p-8 text-center">
        <h1 className="text-lg font-bold">{t('Гостевой доступ')}</h1>
        <p className="mt-3 text-sm text-dim">{text}</p>
        {bot.data && (
          <a href={guestBotLink(bot.data, code)} target="_blank" rel="noreferrer noopener" className="mt-6 inline-block">
            <Button variant="primary" tabIndex={-1}><Send size={15} /> {t('Открыть через Telegram')}</Button>
          </a>
        )}
        <p className="mt-4 text-xs text-mute">{t('Страница открывается только тому, кому выдан доступ: бот узнаёт его по учётной записи Telegram.')}</p>
      </div>
    </div>
  );
}
