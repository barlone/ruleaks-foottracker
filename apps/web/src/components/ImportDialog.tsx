import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { AlertTriangle, FileUp } from 'lucide-react';
import { EXPORT_EXTENSION, fmtBytes } from '@ft/shared';
import { trpc, type RouterOutputs } from '../lib/trpc.ts';
import { errorCode, errorText } from '../lib/errors.ts';
import { fmtDate } from '../lib/format.ts';
import { toast } from '../lib/toast.ts';
import { t } from '../lib/i18n.ts';
import { ProcessDialog } from './ProgressDialog.tsx';
import { isCancelled, useProcess, type ProcessHandle } from './process.ts';
import { Button, Dialog, Field, FilePicker, Input, Spinner, Tag } from './ui.tsx';

// Окно «Импорт из файла»: выбрать файл экспорта (.ftx) и, если нужно, пароль → сервер показывает, что внутри
// и что уже было импортировано раньше (будет перезаписано целиком) → подтверждение → переход к объекту.
// Файл уходит на сервер частями (у сервера предел размера запроса); ход загрузки и чтения файла, а потом
// записи в базу — в окне процесса (ProcessDialog). Отменить можно загрузку и чтение, но не запись.

type Preview = RouterOutputs['imports']['inspect'];

/** Длина части в символах base64 (кратна 4 — каждая часть декодируется отдельно). */
const CHUNK = 6_000_000;

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error(t('Не удалось прочитать файл')));
    r.readAsDataURL(file);
  });
}

const NOUN = { dossier: 'досье', investigation: 'расследование' } as const;

/** «досье «Название»» — в списке перезаписываемых объектов. */
const objectName = (type: keyof typeof NOUN, title: string) =>
  type === 'dossier' ? t('досье «{title}»', { title }) : t('расследование «{title}»', { title });

export function ImportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  // Прямой клиент: запросам нужен signal окна процесса для «Отмены».
  const client = trpc.useUtils().client;
  const process = useProcess();

  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [uploadId, setUploadId] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [needPassword, setNeedPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setFile(null);
    setPassword('');
    setUploadId(null);
    setPreview(null);
    setNeedPassword(false);
    setError(null);
  };
  const close = (v: boolean) => {
    if (busy) return;
    if (!v) reset();
    onOpenChange(v);
  };

  const sendFile = async (f: File, p: ProcessHandle): Promise<string> => {
    p.set({ value: null, status: t('Читаю файл…') });
    const data = await readBase64(f);
    const parts = Math.ceil(data.length / CHUNK);
    let id: string | undefined;
    for (let i = 0; i < parts; i++) {
      p.set({ value: i / parts, status: parts > 1 ? t('Загрузка на сервер: часть {i} из {parts}', { i: i + 1, parts }) : t('Загрузка на сервер…') });
      id = (await client.imports.upload.mutate({ uploadId: id, chunk: data.slice(i * CHUNK, (i + 1) * CHUNK) }, { signal: p.signal })).uploadId;
    }
    setUploadId(id!);
    return id!;
  };

  const open_ = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const preview = await process.run(
        t('Импорт из файла'),
        async (p) => {
          let id = uploadId ?? (await sendFile(file, p));
          p.set({ value: null, status: t('Сервер расшифровывает и проверяет файл…') });
          const inspect = () => client.imports.inspect.mutate({ uploadId: id, password }, { signal: p.signal });
          try {
            return await inspect();
          } catch (e) {
            // Сервер перезапускался или файл пролежал дольше получаса — загружаем заново.
            if (errorCode(e) !== 'UPLOAD_EXPIRED') throw e;
            id = await sendFile(file, p);
            p.set({ value: null, status: t('Сервер расшифровывает и проверяет файл…') });
            return await inspect();
          }
        },
        { cancellable: true },
      );
      setPreview(preview);
    } catch (e) {
      if (isCancelled(e)) return;
      const code = errorCode(e);
      setNeedPassword(code === 'NEED_PASSWORD' || code === 'BAD_PASSWORD');
      // Файл не подошёл — следующий выбор загружается заново.
      if (code !== 'NEED_PASSWORD' && code !== 'BAD_PASSWORD') setUploadId(null);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!uploadId) return;
    setBusy(true);
    try {
      // Подтверждение запускает единую транзакцию. Закрытие окна её не отменяет.
      const r = await process.run(t('Импорт'), async (p) => {
        p.set({ status: t('Сервер записывает объекты в базу…'), detail: preview?.root.title });
        return client.imports.commit.mutate({ uploadId, password });
      });
      await Promise.all([utils.dossiers.invalidate(), utils.investigations.invalidate(), utils.tags.invalidate(), utils.relations.invalidate()]);
      toast(t('Импортировано: {title}', { title: preview?.root.title ?? '' }));
      setBusy(false);
      close(false);
      if (r.type === 'dossier') void navigate({ to: '/dossiers/$id', params: { id: r.id } });
      else void navigate({ to: '/investigations/$id', params: { id: r.id } });
    } catch (e) {
      setBusy(false);
      setError(errorText(e));
      // Загрузка израсходована (сервер её забыл) — начать с выбора файла.
      setUploadId(null);
      setPreview(null);
    }
  };

  const overwrites = preview
    ? [
        ...(preview.investigation?.existing ? [{ title: preview.investigation.existing.title, type: 'investigation' as const }] : []),
        ...preview.dossiers.flatMap((d) => (d.existing ? [{ title: d.existing.title, type: 'dossier' as const }] : [])),
      ]
    : [];

  return (
    <Dialog open={open} onOpenChange={close} title={t('Импорт из файла')}>
      {!preview ? (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void open_();
          }}
        >
          <Field label={t('Файл экспорта')}>
            <FilePicker
              accept={`.${EXPORT_EXTENSION}`}
              disabled={busy}
              onFiles={([f]) => {
                setFile(f ?? null);
                setUploadId(null);
                setNeedPassword(false);
                setError(null);
              }}
            />
          </Field>
          <Field label={t('Пароль')} hint={needPassword ? undefined : t('Только если его задали при экспорте.')}>
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              maxLength={256}
              autoComplete="off"
              autoFocus={needPassword}
              className={needPassword ? 'border-warn/60' : undefined}
            />
          </Field>
          {error && <p className="text-sm text-danger">{error}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => close(false)} disabled={busy}>{t('Отмена')}</Button>
            <Button type="submit" variant="primary" disabled={!file || busy}>
              {busy ? <Spinner className="border-mint-ink/30 border-t-mint-ink" /> : <FileUp size={15} />} {t('Открыть')}
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Tag tone="dim">{t(NOUN[preview.root.type])}</Tag>
              {preview.passwordProtected && <Tag tone="dim">{t('с паролем')}</Tag>}
              <Tag tone={preview.editable ? 'mint' : 'warn'}>{preview.editable ? t('редактирование доступно') : t('автор: без редактирования')}</Tag>
            </div>
            <div className="mt-2 text-lg font-bold">{preview.root.title}</div>
            <div className="mt-1 font-mono text-[11px] text-mute">
              {preview.author ? `${preview.author} · ` : ''}{t('экспорт {date}', { date: fmtDate(preview.exportedAt, true) })}
            </div>
            {preview.note && <p className="mt-2 whitespace-pre-wrap text-sm text-dim">{preview.note}</p>}
          </div>

          <div className="rounded-xl border border-line-soft p-3 text-sm">
            <div className="label-mono mb-2">{t('В файле')}</div>
            <ul className="space-y-1">
              {preview.investigation && (
                <li>
                  {t('Расследование: узлов {nodes}, фактов {facts}, гипотез {hypotheses}', {
                    nodes: preview.investigation.nodes,
                    facts: preview.investigation.facts,
                    hypotheses: preview.investigation.hypotheses,
                  })}
                </li>
              )}
              {preview.dossiers.length > 0 && (
                <li>
                  {t('Досье ({n}): {titles}', { n: preview.dossiers.length, titles: preview.dossiers.map((d) => d.title).join(', ') })}
                </li>
              )}
              <li className="font-mono text-xs text-dim">
                {t('связей {relations} · фото {media} · снимков поиска {searches}', { relations: preview.relations, media: preview.media, searches: preview.searches })}
              </li>
            </ul>
          </div>

          <p className="text-sm">{t('Объём вложений')} {fmtBytes(preview.mediaBytes)}</p>
          {preview.removedArchives.length > 0 && (
            <div className="text-sm text-danger">
              <strong>{t('Ссылок с этими архивами страниц в файле нет — при замене архивы пропадут из досье')}</strong>
              <ul className="max-h-40 overflow-auto break-words">
                {preview.removedArchives.map((a, i) => <li key={i}>{a.title} · {a.url} · {fmtDate(a.at, true)} · {a.files.join(', ')}{a.drive && ` · ${t('файлы останутся на Google Диске')}`}</li>)}
              </ul>
            </div>
          )}
          {overwrites.length > 0 && (
            <div className="rounded-xl border border-danger/40 bg-danger/10 p-3 text-sm">
              <div className="mb-1.5 flex items-center gap-2 font-semibold text-danger"><AlertTriangle size={15} /> {t('Полная перезапись')}</div>
              <p className="text-text">
                {t('Эти объекты у вас уже есть — из прошлого импорта или это оригиналы, из которых сделан файл. Их содержимое будет полностью заменено данными из файла, правки после экспорта пропадут (видимость и доступы сохранятся):')}
              </p>
              <p className="mt-1.5 text-dim">
                {t('Останется то, чего файл не содержит: участники групп вне файла, архивы страниц, цвета и пары атрибутов, ссылки на досье вне файла.')}
              </p>
              <ul className="mt-2 list-disc space-y-0.5 pl-5">
                {overwrites.map((o, i) => <li key={i}>{objectName(o.type, o.title)}</li>)}
              </ul>
            </div>
          )}

          {error && <p className="text-sm text-danger">{error}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => { setPreview(null); setError(null); }} disabled={busy}>{t('Назад')}</Button>
            <Button variant={overwrites.length ? 'danger' : 'primary'} onClick={() => void run()} disabled={busy}>
              {busy ? <Spinner /> : <FileUp size={15} />} {overwrites.length ? t('Перезаписать') : t('Импортировать')}
            </Button>
          </div>
        </div>
      )}
      <ProcessDialog process={process} />
    </Dialog>
  );
}
