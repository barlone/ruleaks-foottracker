import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, File, Folder, RefreshCw } from 'lucide-react';
import type { WorkerFileEntry } from '@ft/shared';
import { Select, Spinner, WarnNote } from '../../components/ui.tsx';
import { errorText } from '../../lib/errors.ts';
import { fmtBytes, fmtDate } from '../../lib/format.ts';
import { t } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';

/** Выбранный файл папки воркера. */
export interface WorkerFilePick {
  workerId: string;
  workerName: string;
  path: string;
  size: number;
}

/**
 * Обзор папки файлов своего воркера (dsStalkerWorker, [storage] dir) и выбор файла: подпапки, имена, размеры. Сервер
 * читает папку через туннель (routers/workers.ts files), пока воркер на связи. Видны только файлы под accept и папки.
 */
export function WorkerFilePicker({ accept, value, onChange, disabled }: {
  accept: RegExp; value: WorkerFilePick | null; onChange: (v: WorkerFilePick | null) => void; disabled?: boolean;
}) {
  const sources = trpc.workers.fileSources.useQuery(undefined, { refetchInterval: 30_000 });
  const list = sources.data ?? [];
  const [workerId, setWorkerId] = useState<string | null>(null);
  const [path, setPath] = useState('');
  const worker = list.find((w) => w.id === workerId) ?? list.find((w) => w.online) ?? list[0] ?? null;
  useEffect(() => {
    if (worker && worker.id !== workerId) setWorkerId(worker.id);
  }, [worker?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const { client } = trpc.useUtils();
  const input = { workerId: worker?.id ?? '', path };
  // Процедура — mutation, чтобы имена папок не попадали в адрес запроса; для страницы это обычное чтение.
  const folder = useQuery({
    queryKey: ['workers.files', input], queryFn: ({ signal }) => client.workers.files.mutate(input, { signal }), enabled: !!worker?.online, retry: false,
  });

  if (sources.isLoading) return <div className="text-xs text-dim"><Spinner /> {t('Ищем ваши воркеры…')}</div>;
  if (!worker) {
    return (
      <WarnNote>
        {t('Нет вашего воркера с папкой файлов. В окне dsStalkerWorker на вкладке «Настройки» выберите «Папку файлов» — воркер должен быть привязан по приглашению (WireGuard) и быть на связи.')}
      </WarnNote>
    );
  }
  const parts = path ? path.split('/') : [];
  const go = (p: string) => {
    setPath(p);
    onChange(null);
  };
  const entries = (folder.data?.entries ?? []).filter((e) => e.dir || accept.test(e.name));
  const hiddenFiles = (folder.data?.entries.length ?? 0) - entries.length;
  const pick = (e: WorkerFileEntry) => {
    const p = path ? `${path}/${e.name}` : e.name;
    if (e.dir) go(p);
    else onChange({ workerId: worker.id, workerName: worker.name, path: p, size: e.size });
  };

  return (
    <div className={`space-y-2 ${disabled ? 'pointer-events-none opacity-60' : ''}`}>
      {list.length > 1 && (
        <Select value={worker.id} onChange={(e) => { setWorkerId(e.target.value); go(''); }} className="w-full">
          {list.map((w) => <option key={w.id} value={w.id}>{w.name}{w.online ? '' : ` — ${t('не на связи')}`}</option>)}
        </Select>
      )}
      {!worker.online ? (
        <WarnNote>{t('Воркер «{name}» сейчас не на связи — запустите его, и папка появится здесь', { name: worker.name })}</WarnNote>
      ) : (
        <div className="rounded-md border border-line-soft">
          <div className="flex flex-wrap items-center gap-1 border-b border-line-soft px-2 py-1.5 font-mono text-xs">
            <button type="button" className="cursor-pointer text-mint hover:underline" onClick={() => go('')} title={t('Корень папки файлов воркера')}>
              {worker.name}
            </button>
            {parts.map((p, i) => (
              <span key={i} className="inline-flex items-center gap-1">
                <ChevronRight size={11} className="text-mute" />
                <button type="button" className="cursor-pointer text-mint hover:underline" onClick={() => go(parts.slice(0, i + 1).join('/'))}>{p}</button>
              </span>
            ))}
            <span className="flex-1" />
            <button type="button" className="cursor-pointer text-mute hover:text-mint" onClick={() => void folder.refetch()} title={t('Обновить')}>
              <RefreshCw size={12} className={folder.isFetching ? 'animate-spin' : undefined} />
            </button>
          </div>
          <div className="max-h-64 overflow-y-auto">
            {folder.isLoading && <div className="px-2.5 py-2 text-xs text-dim"><Spinner /> {t('Читаем папку на компьютере с воркером…')}</div>}
            {folder.error && <div className="p-2"><WarnNote>{errorText(folder.error)}</WarnNote></div>}
            {folder.data && !entries.length && <div className="px-2.5 py-2 text-xs text-mute">{t('Здесь нет подходящих файлов')}</div>}
            {entries.map((e) => {
              const p = path ? `${path}/${e.name}` : e.name;
              const on = !e.dir && value?.workerId === worker.id && value.path === p;
              return (
                <button
                  key={e.name}
                  type="button"
                  onClick={() => pick(e)}
                  className={`flex w-full cursor-pointer items-center gap-2 px-2.5 py-1 text-left text-sm hover:bg-mint/10 ${on ? 'bg-mint/15 text-mint' : ''}`}
                >
                  {e.dir ? <Folder size={13} className="shrink-0 text-mint" /> : <File size={13} className="shrink-0 text-dim" />}
                  <span className="min-w-0 flex-1 truncate">{e.name}</span>
                  {!e.dir && <span className="shrink-0 font-mono text-[10px] text-mute">{fmtBytes(e.size)}</span>}
                  <span className="shrink-0 font-mono text-[10px] text-mute">{fmtDate(new Date(e.mtime).toISOString())}</span>
                </button>
              );
            })}
            {folder.data?.truncated && <div className="px-2.5 py-1 text-xs text-mute">{t('Показаны не все элементы папки — разложите файлы по подпапкам')}</div>}
            {hiddenFiles > 0 && <div className="px-2.5 py-1 text-xs text-mute">{t('Других файлов здесь: {n}', { n: hiddenFiles })}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
