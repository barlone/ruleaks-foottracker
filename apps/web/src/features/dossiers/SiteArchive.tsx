import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Archive, CloudUpload, Download, ExternalLink, Eye, FileText, HardDrive, Info, Link2, Monitor } from 'lucide-react';
import {
  ARCHIVE_FORMATS, ARCHIVE_FORMAT_LABELS, WACZ_ATTACH_MAX_BYTES, WORKER_WACZ_MAX_BYTES, isArchiveActive, parsePublicDriveLink, publicDriveViewUrl, type ArchiveChannelView, type ArchiveFormat, type ArchiveJobView, type ArchivePartStatus,
  type ArchiveStoreView, type ArchiveTarget, type DriveStatusView, type LinkArchive, type WaczPdfLayout, type WorkerFileSource,
} from '@ft/shared';
import { ProgressDialog } from '../../components/ProgressDialog.tsx';
import { Button, ConfirmDeleteBtn, CopyButton, Dialog, Field, FilePicker, Input, Segmented, Select, Spinner, Tag, WarnNote } from '../../components/ui.tsx';
import { codeText, errorText } from '../../lib/errors.ts';
import { fmtBytes, fmtDate } from '../../lib/format.ts';
import { t, tj } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';
import { WaczMetaDialog } from './WaczMeta.tsx';
import { WorkerFilePicker, type WorkerFilePick } from './WorkerFiles.tsx';
import { LayoutField, WaczPdfDialog, WaczPdfProgress } from './WaczPdf.tsx';
import { archiveFileUrl, archiveProgress, driveConnectUrl, savedFileUrl, targetAllowed, uploadWacz, useWaczAttachJob, useWaczPdf, type TargetChoice } from './siteArchive.ts';

// Архив страницы ссылки досье: выбор форматов (в окне добавления ссылки и из строки ссылки), окно ожидания
// (задание идёт на сервере — окно можно свернуть), итог, сохранение на Google Диск и сохранённые архивы у ссылки.

export interface ArchiveCfg {
  formats: ArchiveFormat[];
  demo: boolean;
  keepMin: number;
  /** Есть плеер WACZ ([site-archive] player-url): у веб-архивов кнопка «Просмотр». */
  player: boolean;
}

const PART_STATUS: Record<ArchivePartStatus, string> = {
  pending: 'ожидает',
  running: 'снимается…',
  ok: 'готов',
  failed: 'не получился',
  skipped: 'пропущен',
};

const PHASE: Record<'queued' | 'capturing' | 'finishing' | 'uploading', string> = {
  queued: 'Страница в очереди службы архивации…',
  capturing: 'Браузер службы открыл страницу и снимает её…',
  finishing: 'Проверка файлов…',
  uploading: 'Сохранение архива…',
};

const FORMAT_HINT: Record<ArchiveFormat, string> = {
  pdf: 'страница целиком, как при печати',
  wacz: 'полная запись страницы со всеми ресурсами — для просмотра «как в браузере»',
};

const formatShort = (f: ArchiveFormat) => (f === 'pdf' ? 'PDF' : 'WACZ');

function Check({ checked, onChange, disabled, children }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: ReactNode }) {
  return (
    <label className={`flex items-start gap-2 text-sm ${disabled ? 'opacity-60' : 'cursor-pointer'}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="mt-1 accent-[var(--color-mint)]" />
      <span>{children}</span>
    </label>
  );
}

/** Подключение Google Диска одной строкой: куда сохранится архив или как подключить. */
export function DriveLine({ drive, onDisconnect }: { drive: DriveStatusView | null; onDisconnect?: () => void }) {
  if (!drive) return null;
  if (drive.connected) {
    return (
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-dim">
        <CloudUpload size={12} className="text-mint" />
        <span>{t('Сохранится на Google Диск {email}, папка «{folder}»', { email: drive.email ?? '', folder: drive.folderName })}</span>
        {drive.demo && <Tag tone="warn">{t('имитация')}</Tag>}
        {onDisconnect && <button type="button" onClick={onDisconnect} className="cursor-pointer text-mute underline hover:text-danger">{t('отключить')}</button>}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-xs text-dim">
      <CloudUpload size={12} />
      <span>{t('Google Диск не подключён — файлы можно будет только скачать.')}</span>
      <a href={driveConnectUrl()} className="text-mint hover:underline">{t('Подключить Google Диск')}</a>
    </div>
  );
}

export type { TargetChoice } from './siteArchive.ts';

function TargetOption({ checked, disabled, onPick, title, children }: { checked: boolean; disabled?: boolean; onPick: () => void; title: string; children?: ReactNode }) {
  return (
    <label className={`flex items-start gap-2 text-sm ${disabled ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
      <input type="radio" name="archive-target" checked={checked} disabled={disabled} onChange={onPick} className="mt-1 accent-[var(--color-mint)]" />
      <span className="min-w-0">
        <span className={disabled ? 'text-mute' : undefined}>{title}</span>
        {children && <span className="block text-xs text-mute">{children}</span>}
      </span>
    </label>
  );
}

/** Подпись варианта «На компьютере с воркером»: какой воркер (выбор, если их несколько на связи) и место в его папке. */
function WorkerTarget({ choice }: { choice: TargetChoice }) {
  const online = choice.workers.filter((w) => w.online);
  const store = trpc.workers.store.useQuery({ workerId: choice.workerId ?? '' }, { enabled: choice.value === 'worker' && !!choice.workerId, staleTime: 15_000, retry: false });
  if (!choice.workers.length) return <>{t('нет воркера с папкой файлов — подключите его в разделе «Воркеры»')}</>;
  if (!online.length) return <>{t('воркер не на связи')}</>;
  const s = store.data;
  return (
    <span className="flex flex-wrap items-center gap-x-2">
      {online.length > 1 ? (
        <select value={choice.workerId ?? ''} onChange={(e) => choice.onWorker(e.target.value)} className="rounded border border-line bg-transparent px-1 text-xs">
          {online.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
      ) : <span>{t('«{name}», подпапка dsStalker', { name: online[0]!.name })}</span>}
      {s && (
        <span>
          {s.limit > 0
            ? t('занято {used} из {quota}', { used: fmtBytes(s.used), quota: fmtBytes(s.limit) })
            : s.free !== null ? t('свободно на диске {free}', { free: fmtBytes(s.free) }) : null}
        </span>
      )}
      {store.error && <span className="text-danger">{errorText(store.error)}</span>}
    </span>
  );
}

/**
 * Куда сохранить снятый архив: только скачать, хранилище сервера (в счёт квоты — её выдаёт администратор), Google
 * Диск пользователя, папка файлов своего воркера dsStalkerWorker (подпапка dsStalker; открывается, пока он на связи).
 */
export function TargetField({ choice, drive, keepMin, onDisconnect }: { choice: TargetChoice; drive: DriveStatusView | null; keepMin: number; onDisconnect?: () => void }) {
  const { store } = choice;
  const serverOk = targetAllowed('server', drive, store);
  return (
    <Field group label={t('Куда сохранить')}>
      <div className="space-y-2">
        <TargetOption checked={choice.value === 'download'} onPick={() => choice.onChange('download')} title={t('Только скачать')}>
          {t('файлы ждут на сервере {min} мин., потом удаляются', { min: keepMin })}
        </TargetOption>
        <TargetOption checked={choice.value === 'server'} disabled={!serverOk} onPick={() => choice.onChange('server')} title={t('На сервере')}>
          {store?.state === 'ok'
            ? <>{t('занято {used} из {quota}', { used: fmtBytes(store.used), quota: fmtBytes(store.quota) })}{!serverOk && <> — {t('квота исчерпана')}</>}</>
            : store?.state === 'off' ? t('хранилище на сервере не настроено') : t('должен разрешить администратор')}
        </TargetOption>
        <TargetOption checked={choice.value === 'drive'} disabled={!drive?.connected} onPick={() => choice.onChange('drive')} title={t('Google Диск')}>
          {drive?.connected ? (
            <span className="flex flex-wrap items-center gap-x-2">
              <span>{t('{email}, папка «{folder}»', { email: drive.email ?? '', folder: drive.folderName })}</span>
              {drive.demo && <Tag tone="warn">{t('имитация')}</Tag>}
              {onDisconnect && <button type="button" onClick={onDisconnect} className="cursor-pointer underline hover:text-danger">{t('отключить')}</button>}
            </span>
          ) : (
            <span className="flex flex-wrap items-center gap-x-2">
              <span>{t('не подключён')}</span>
              {drive && <a href={driveConnectUrl()} className="text-mint hover:underline">{t('Подключить Google Диск')}</a>}
            </span>
          )}
        </TargetOption>
        <TargetOption
          checked={choice.value === 'worker'}
          disabled={!targetAllowed('worker', drive, store, choice.workers)}
          onPick={() => choice.onChange('worker')}
          title={t('На компьютере с воркером')}
        >
          <WorkerTarget choice={choice} />
        </TargetOption>
      </div>
    </Field>
  );
}

/** Выбор канала выхода службы и его значение (useArchiveChannels + useChannelChoice). */
export interface ChannelChoice {
  channels: ArchiveChannelView[];
  value: string | undefined;
  onChange: (name: string) => void;
}

/**
 * Канал выхода: через какой выходной узел служба откроет страницу — сайт увидит адрес узла. Выбирать есть из чего
 * только при двух каналах и больше; недоступный узел помечен, захват через него не получится.
 */
export function ChannelField({ choice }: { choice: ChannelChoice }) {
  if (choice.channels.length < 2) return null;
  const current = choice.channels.find((c) => c.name === choice.value);
  return (
    <Field label={t('Канал')} hint={t('Через какой выходной узел служба откроет страницу — сайт увидит адрес узла.')}>
      <Select value={choice.value} onChange={(e) => choice.onChange(e.target.value)} className="w-full">
        {choice.channels.map((c) => (
          <option key={c.name} value={c.name}>{c.up ? c.label : `${c.label} — ${t('не отвечает')}`}</option>
        ))}
      </Select>
      {current && !current.up && <div className="mt-2"><WarnNote>{t('Выходной узел канала не отвечает — страница, скорее всего, не откроется')}</WarnNote></div>}
    </Field>
  );
}

/** Подпись «канал: …» захвата или сохранённого архива. */
const channelText = (c: { label: string } | null | undefined) => (c ? t('канал: {label}', { label: c.label }) : null);

/** Форматы архива (пустой выбор — архив не снимается), место хранения и канал выхода. */
export function ArchiveFormatsField({ cfg, drive, value, onChange, label, onDisconnect, channel, target, onAttach }: {
  cfg: ArchiveCfg; drive: DriveStatusView | null; value: ArchiveFormat[]; onChange: (v: ArchiveFormat[]) => void; label?: string;
  onDisconnect?: () => void; channel?: ChannelChoice; target?: TargetChoice;
  /** Перейти к подключению готового WACZ — тогда под форматами совет снять страницу самому через ArchiveWeb.page. */
  onAttach?: () => void;
}) {
  const toggle = (f: ArchiveFormat, on: boolean) => onChange(cfg.formats.filter((x) => (x === f ? on : value.includes(x))));
  return (
    <>
    <Field
      label={label ?? t('Архив страницы')}
      hint={channel?.channels.length
        ? t('Страницу откроет браузер службы архивации — через канал выхода, не с вашего адреса.')
        : t('Страницу откроет браузер службы архивации — с адреса сервера, не вашего.')}
    >
      <div className="space-y-1.5">
        {cfg.formats.map((f) => (
          <Check key={f} checked={value.includes(f)} onChange={(on) => toggle(f, on)}>
            {t(ARCHIVE_FORMAT_LABELS[f])} <span className="text-xs text-mute">— {t(FORMAT_HINT[f])}</span>
          </Check>
        ))}
      </div>
      {value.length > 0 && !target && <div className="mt-2"><DriveLine drive={drive} onDisconnect={onDisconnect} /></div>}
      {cfg.demo && <div className="mt-2"><WarnNote>{t('Имитация: служба архивации не настроена, файлы будут вымышленными')}</WarnNote></div>}
    </Field>
    {onAttach && (
      <div className="rounded-md border border-line-soft bg-mint/5 px-3 py-2 text-xs text-dim">
        {tj('Если сайт не открывается через доступные каналы или требует войти в аккаунт, пройти капчу или проверку «не робот» — снимите страницу сами в своём браузере через {awp} (расширение для Chrome или приложение), а получившийся WACZ подключите на вкладке {attach}.', {
          awp: <a href="https://archiveweb.page/" target="_blank" rel="noopener noreferrer" className="text-mint underline-offset-2 hover:underline">ArchiveWeb.page</a>,
          attach: <button type="button" onClick={onAttach} className="cursor-pointer text-mint underline-offset-2 hover:underline">{t('«Подключить готовый WACZ»')}</button>,
        })}
      </div>
    )}
    {target && value.length > 0 && <TargetField choice={target} drive={drive} keepMin={cfg.keepMin} onDisconnect={onDisconnect} />}
    {channel && value.length > 0 && <ChannelField choice={channel} />}
    </>
  );
}

const partsLine = (j: ArchiveJobView) => j.parts.map((p) => `${t(ARCHIVE_FORMAT_LABELS[p.format])} — ${t(PART_STATUS[p.status])}`).join(' · ');

/**
 * Окно ожидания: задание ведёт сервер, «Свернуть» только прячет окно — архив продолжает сниматься. Без onHide
 * (открытие с сервера) свернуть нельзя — только дождаться или отменить.
 */
export function ArchiveProgress({ job, title, onHide, onCancel, cancelling }: {
  job: ArchiveJobView | null;
  title?: string;
  onHide?: () => void;
  onCancel: () => void;
  cancelling: boolean;
}) {
  const active = !!job && isArchiveActive(job.state);
  return (
    <ProgressDialog
      open={active}
      title={title ?? t('Архив страницы')}
      value={job ? archiveProgress(job) : null}
      status={job && active ? t(PHASE[job.state as keyof typeof PHASE]) : undefined}
      detail={job ? <><div className="truncate" title={job.url}>{job.url}</div>{job.channel && <div>{channelText(job.channel)}</div>}<div>{partsLine(job)}</div></> : undefined}
      startedAt={job ? Date.parse(job.startedAt) : null}
      onHide={onHide}
      onCancel={onCancel}
      cancelling={cancelling}
    />
  );
}

/** Что открыть в плеере WACZ: сохранённый на Диск архив ссылки или файл задания, ещё лежащий в службе. */
export type ArchiveViewTarget = { dossierId: string; itemId: string; archiveId: string } | { jobId: string };

/** Ссылки «просмотр» (WACZ, если есть плеер), «открыть» (PDF) и «скачать» одного файла. */
function FileLinks({ format, href, inlineHref, onView, onInfo }: { format: ArchiveFormat; href: string; inlineHref: string; onView?: () => void; onInfo?: () => void }) {
  return (
    <>
      {format === 'wacz' && onInfo && (
        <button type="button" onClick={onInfo} title={t('Сведения об архиве: datapackage.json, подпись, страницы')} className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-line px-2 py-0.5 text-xs text-mint hover:bg-mint/10">
          <Info size={12} /> {t('Сведения')}
        </button>
      )}
      {format === 'wacz' && onView && (
        <button type="button" onClick={onView} className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-line px-2 py-0.5 text-xs text-mint hover:bg-mint/10">
          <Eye size={12} /> {t('Просмотр')}
        </button>
      )}
      {format === 'pdf' && (
        <a href={inlineHref} target="_blank" rel="noopener" title={t('Открыть в новой вкладке')} className="text-mute hover:text-mint">
          <ExternalLink size={13} />
        </a>
      )}
      <a href={href} download className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-0.5 text-xs text-mint hover:bg-mint/10">
        <Download size={12} /> {t('Скачать')}
      </a>
    </>
  );
}

function Sha({ value }: { value: string }) {
  return (
    <div className="mt-1 flex items-center gap-1 font-mono text-[10px] text-mute">
      <span className="truncate" title={value}>sha256 {value}</span>
      <CopyButton value={value} title={t('Копировать sha256')} />
    </div>
  );
}

/** Итог: по каждому формату — файл или почему не получился; сохранение на сервере или на Google Диск. */
export function ArchiveResultDialog({ job, cfg, drive, store, onClose, onDismiss, onSave, saving, onView, workers = [] }: {
  job: ArchiveJobView | null; cfg: ArchiveCfg; drive: DriveStatusView | null; store: ArchiveStoreView | null; onClose: () => void; onDismiss: (id: string) => void;
  onSave: (id: string, target: 'server' | 'drive' | 'worker', workerId?: string) => void; saving: boolean; onView?: (target: ArchiveViewTarget) => void;
  /** Свои воркеры с папкой файлов: «Сохранить на компьютере …» — у тех, что на связи. */
  workers?: WorkerFileSource[];
}) {
  const saved = job?.drive.status === 'saved' ? job.drive.archiveId : null;
  const url = (p: ArchiveFormat, inline = false) => (saved ? savedFileUrl(job!.dossierId, job!.itemId, saved, p, inline) : archiveFileUrl(job!.id, p, inline));
  return (
    <Dialog open={!!job && !isArchiveActive(job.state)} onOpenChange={(v) => !v && onClose()} title={t('Архив страницы')}>
      {job && (
        <div className="space-y-4">
          <div className="min-w-0">
            <a href={job.url} target="_blank" rel="noreferrer noopener" className="block truncate font-mono text-xs text-mint hover:underline">{job.url}</a>
            <div className="mt-0.5 font-mono text-[10px] text-mute">
              {job.state === 'done'
                ? t('снят {date}', { date: fmtDate(job.finishedAt ?? job.startedAt, true) })
                : t('завершено {date}', { date: fmtDate(job.finishedAt ?? job.startedAt, true) })}
              {job.channel && <> · {channelText(job.channel)}</>}
              {job.expiresAt && job.state === 'done' && !saved && <> · {t('файлы доступны до {time}', { time: fmtDate(job.expiresAt, true) })}</>}
            </div>
          </div>
          {cfg.demo && <WarnNote>{t('Имитация: служба архивации не настроена, файлы вымышленные')}</WarnNote>}
          {job.state === 'cancelled' && <div className="text-sm text-dim">{t('Архивация отменена')}</div>}
          {job.error && <div className="font-mono text-xs text-danger">{codeText(job.error)}</div>}
          <div className="space-y-2">
            {job.parts.map((p) => (
              <div key={p.format} className="rounded-lg border border-line-soft px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="flex-1 text-sm">{t(ARCHIVE_FORMAT_LABELS[p.format])}</span>
                  {p.status === 'ok' ? (
                    <>
                      {p.size !== null && <span className="font-mono text-[10px] text-mute">{fmtBytes(p.size)}</span>}
                      <FileLinks
                        format={p.format}
                        href={url(p.format)}
                        inlineHref={url(p.format, true)}
                        onView={onView && (() => onView(saved ? { dossierId: job.dossierId, itemId: job.itemId, archiveId: saved } : { jobId: job.id }))}
                      />
                    </>
                  ) : (
                    <Tag tone={p.status === 'failed' ? 'danger' : 'dim'}>{t(PART_STATUS[p.status])}</Tag>
                  )}
                </div>
                {p.sha256 && <Sha value={p.sha256} />}
                {p.error && p.status !== 'ok' && <div className="mt-1 truncate font-mono text-[10px] text-mute" title={p.error}>{p.error}</div>}
              </div>
            ))}
          </div>

          {job.state === 'done' && (
            <div className="rounded-lg border border-line-soft px-3 py-2 text-xs">
              {job.drive.status === 'saved' && (
                job.target === 'server'
                  ? <div className="flex items-center gap-2 text-mint"><HardDrive size={13} /> {t('Сохранено на сервере и записано в досье')}</div>
                  : job.target === 'worker'
                  ? <div className="flex items-center gap-2 text-mint"><Monitor size={13} /> {t('Сохранено на компьютере с воркером и записано в досье')}</div>
                  : <div className="flex items-center gap-2 text-mint"><CloudUpload size={13} /> {t('Сохранено на Google Диск и записано в досье')}</div>
              )}
              {job.drive.status === 'uploading' && <div className="flex items-center gap-2 text-dim"><Spinner className="size-3" /> {t('Сохранение архива…')}</div>}
              {(job.drive.status === 'none' || job.drive.status === 'failed') && (
                <div className="space-y-2">
                  {job.drive.error && <div className="font-mono text-danger">{codeText(job.drive.error)}</div>}
                  <div className="flex flex-wrap gap-2">
                    {store?.state === 'ok' && (
                      <Button size="sm" variant="ghost" onClick={() => onSave(job.id, 'server')} disabled={saving} title={t('занято {used} из {quota}', { used: fmtBytes(store.used), quota: fmtBytes(store.quota) })}>
                        <HardDrive size={13} /> {t('Сохранить на сервере')}
                      </Button>
                    )}
                    {drive?.connected && (
                      <Button size="sm" variant="ghost" onClick={() => onSave(job.id, 'drive')} disabled={saving}>
                        <CloudUpload size={13} /> {t('Сохранить на Google Диск')}
                      </Button>
                    )}
                    {workers.filter((w) => w.online).map((w) => (
                      <Button key={w.id} size="sm" variant="ghost" onClick={() => onSave(job.id, 'worker', w.id)} disabled={saving}>
                        <Monitor size={13} /> {t('Сохранить на компьютере «{name}»', { name: w.name })}
                      </Button>
                    ))}
                  </div>
                  {!drive?.connected && <DriveLine drive={drive} />}
                  <div className="text-mute">{t('Пока архив не сохранён, файлы удаляются со службы через {min} мин.', { min: cfg.keepMin })}</div>
                </div>
              )}
            </div>
          )}
          <div className="flex justify-between gap-2">
            {!saved ? <Button variant="ghost" size="sm" onClick={() => onDismiss(job.id)} disabled={saving || job.drive.status === 'uploading'}>{t('Удалить сейчас')}</Button> : <span />}
            <Button variant="primary" size="sm" onClick={onClose}>{t('Готово')}</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/**
 * Строка состояния у ссылки: идёт — с крутилкой (открывает окно ожидания), снят и не сохранён / не получился —
 * открывает итог. Сохранённый на Диск архив показывает список SavedArchives, а не эта строка.
 */
export function ArchiveChip({ job, onOpen }: { job: ArchiveJobView; onOpen: () => void }) {
  const active = isArchiveActive(job.state) || job.drive.status === 'uploading';
  if (!active && job.drive.status === 'saved') return null;
  const ok = job.parts.filter((p) => p.status === 'ok');
  const text = active
    ? job.drive.status === 'uploading' ? t('архив сохраняется…') : t('архив снимается…')
    : job.state === 'done'
      ? job.drive.status === 'failed'
        ? t('архив не удалось сохранить')
        : t('архив: {formats} — не сохранён', { formats: ok.map((p) => formatShort(p.format)).join(' + ') })
      : job.state === 'cancelled' ? t('архивация отменена') : t('архив не получился');
  const tone = active ? 'mint' : job.state === 'done' ? 'warn' : 'dim';
  return (
    <button type="button" onClick={onOpen} className="mt-1.5 cursor-pointer" title={active ? t('Показать ход архивации') : t('Открыть архив страницы')}>
      <Tag tone={tone}>{active ? <Spinner className="size-3" /> : <Archive size={11} />} {text}</Tag>
    </button>
  );
}

/** Файл записи, подключённый по общедоступной ссылке Google Диска. */
const linked = (a: LinkArchive) => a.files.find((f) => f.publicDriveId);
/** Файл записи из папки воркера. */
const onWorker = (a: LinkArchive) => a.files.find((f) => f.workerId);

/** Сохранённые архивы ссылки (LinkArchive): новые сверху; файлы — с Диска того, кто снял, или из хранилища сервера. */
export function SavedArchives({ dossierId, itemId, linkUrl, archives, editable, meId, onRemove, onView, pdfFromWacz }: {
  dossierId: string; itemId: string; linkUrl: string; archives: LinkArchive[]; editable: boolean; meId: string | null; onRemove: (archiveId: string) => void;
  /** url — адрес снятой страницы, если он не тот, что у ссылки сейчас. */
  onView?: (target: ArchiveViewTarget, url?: string) => void;
  /** Служба архивации есть: у архивов с WACZ без PDF кнопка «PDF из WACZ» (редакторам). */
  pdfFromWacz?: boolean;
}) {
  const [all, setAll] = useState(false);
  const [info, setInfo] = useState<string | null>(null);
  const [pdfOf, setPdfOf] = useState<LinkArchive | null>(null);
  const list = [...archives].reverse();
  const shown = all ? list : list.slice(0, 2);
  return (
    <div className="mt-2 space-y-1.5">
      {shown.map((a) => (
        <div key={a.id} className="group/arch rounded-md border border-line-soft px-2.5 py-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Archive size={12} className="text-mint" />
            <span className="font-mono text-[11px] text-dim">{t('архив {date}', { date: fmtDate(a.at, true) })}</span>
            {a.byName && a.by !== meId && <span className="font-mono text-[10px] text-mute">{a.origin ? t('подключил {name}', { name: a.byName }) : t('снял {name}', { name: a.byName })}</span>}
            {a.origin && <span className="font-mono text-[10px] text-mute" title={t('Готовый WACZ, снятый другим сервисом')}>{t('готовый WACZ')}</span>}
            {a.channel && <span className="font-mono text-[10px] text-mute" title={a.channel.name}>{channelText(a.channel)}</span>}
            {a.storage === 'server' && <span className="inline-flex items-center gap-1 font-mono text-[10px] text-mute"><HardDrive size={10} /> {t('на сервере')}</span>}
            {a.storage === 'drive-link' && linked(a) && (
              <a href={publicDriveViewUrl(linked(a)!.publicDriveId!, linked(a)!.publicDriveKey)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-mono text-[10px] text-mute hover:text-mint">
                <CloudUpload size={10} /> {t('по ссылке Google Диска')}
              </a>
            )}
            {a.storage === 'worker' && onWorker(a) && (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-mute" title={onWorker(a)!.workerPath}>
                <Monitor size={10} /> {onWorker(a)!.workerName ? t('на компьютере «{name}»', { name: onWorker(a)!.workerName! }) : a.origin ? t('на компьютере того, кто подключил архив') : t('на компьютере того, кто снял архив')}
              </span>
            )}
            <span className="flex-1" />
            {a.files.map((f) => (
              <span key={f.format} className="inline-flex items-center gap-1.5">
                <span className="font-mono text-[10px] text-mute">{formatShort(f.format)} · {fmtBytes(f.size)}</span>
                <FileLinks
                  format={f.format}
                  href={savedFileUrl(dossierId, itemId, a.id, f.format)}
                  inlineHref={savedFileUrl(dossierId, itemId, a.id, f.format, true)}
                  onView={onView && (() => onView({ dossierId, itemId, archiveId: a.id }, a.url !== linkUrl ? a.url : undefined))}
                  onInfo={() => setInfo(a.id)}
                />
              </span>
            ))}
            {editable && pdfFromWacz && a.files.some((f) => f.format === 'wacz') && !a.files.some((f) => f.format === 'pdf') && (
              <button
                type="button"
                onClick={() => setPdfOf(a)}
                title={t('Сделать PDF главной страницы из этого WACZ')}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-line px-2 py-0.5 text-xs text-mint hover:bg-mint/10"
              >
                <FileText size={11} /> {t('PDF из WACZ')}
              </button>
            )}
            {editable && (
              <span className="opacity-0 group-hover/arch:opacity-100">
                <ConfirmDeleteBtn
                  onConfirm={() => onRemove(a.id)}
                  title={a.storage === 'server'
                    ? t('Удалить архив (файлы удаляются с сервера)')
                    : a.storage === 'drive-link' ? t('Убрать архив из досье (файл останется на Google Диске по ссылке)')
                    : a.storage === 'worker' && a.files.some((f) => f.workerSaved) ? t('Удалить архив (файлы удаляются из папки воркера)')
                    : a.storage === 'worker' ? t('Убрать архив из досье (файл останется в папке воркера)')
                    : a.by === meId ? t('Удалить архив (файлы — в корзину вашего Google Диска)') : t('Убрать архив из досье (файлы останутся на Диске владельца)')}
                />
              </span>
            )}
          </div>
          {a.url && a.url !== linkUrl && <div className="mt-1 wrap-anywhere text-xs text-warn">{t('Снята другая страница — прежний адрес ссылки: {url}', { url: a.url })}</div>}
          {a.files.map((f) => <Sha key={f.format} value={f.sha256} />)}
        </div>
      ))}
      {list.length > 2 && (
        <button type="button" onClick={() => setAll(!all)} className="cursor-pointer font-mono text-[10px] text-mute hover:text-mint">
          {all ? t('свернуть') : t('ещё архивов: {n}', { n: list.length - 2 })}
        </button>
      )}
      <WaczMetaDialog target={info ? { dossierId, itemId, archiveId: info } : null} onClose={() => setInfo(null)} />
      <WaczPdfDialog
        target={pdfOf ? { dossierId, itemId, archiveId: pdfOf.id } : null}
        pageUrl={pdfOf ? pdfOf.pageUrl ?? pdfOf.url ?? linkUrl : null}
        onClose={() => setPdfOf(null)}
      />
    </div>
  );
}

/** Снять архив уже сохранённой ссылки (из строки раздела «Ссылки») или подключить к ней готовый WACZ. */
export function ArchiveStartDialog({ url, cfg, drive, channel, target, attach, onClose, onStart, onDisconnect }: {
  url: string | null; cfg: ArchiveCfg; drive: DriveStatusView | null; channel: ChannelChoice; target: TargetChoice;
  /** Подключение готового WACZ к этой ссылке; onDone — запись появилась в досье. */
  attach: { dossierId: string; itemId: string; onDone: () => void };
  onClose: () => void;
  onStart: (formats: ArchiveFormat[], channel: string | undefined, target: ArchiveTarget) => Promise<void>; onDisconnect: () => void;
}) {
  const [formats, setFormats] = useState<ArchiveFormat[]>([...ARCHIVE_FORMATS]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'capture' | 'attach'>('capture');
  const [attaching, setAttaching] = useState(false);
  return (
    <Dialog open={!!url} onOpenChange={(v) => !v && !attaching && onClose()} title={t('Архив страницы')}>
      {url && (
        <div className="space-y-4">
          <div className="truncate font-mono text-xs text-mint" title={url}>{url}</div>
          <Segmented
            value={mode}
            onChange={(m) => !attaching && setMode(m)}
            options={[{ value: 'capture', label: t('Снять архив') }, { value: 'attach', label: t('Подключить готовый WACZ') }]}
          />
          {mode === 'capture' ? (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                setBusy(true);
                onStart(formats, channel.value, target.value).finally(() => setBusy(false));
              }}
            >
              <ArchiveFormatsField cfg={cfg} drive={drive} value={formats} onChange={setFormats} label={t('Что снять')} onDisconnect={onDisconnect} channel={channel} target={target} onAttach={() => setMode('attach')} />
              <div className="flex justify-end">
                <Button type="submit" variant="primary" disabled={busy || !formats.length}><Archive size={13} /> {t('Снять архив')}</Button>
              </div>
            </form>
          ) : (
            <WaczAttachForm {...attach} store={target.store} onBusy={setAttaching} pdfAvailable />
          )}
        </div>
      )}
    </Dialog>
  );
}

type AttachSource = 'upload' | 'drive-link' | 'worker';

/** Шкала загрузки / скачивания внутри окна. */
function Bar({ done, total }: { done: number; total: number | null }) {
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : null;
  return (
    <div className="space-y-1">
      <div className="h-2 overflow-hidden rounded-full border border-line bg-mint/5" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
        <div className={`h-full rounded-full bg-mint transition-[width] duration-300 ${pct === null ? 'progress-indeterminate' : ''}`} style={pct === null ? undefined : { width: `${pct}%` }} />
      </div>
      <div className="font-mono text-[11px] text-mute">{total ? `${fmtBytes(done)} / ${fmtBytes(total)}` : fmtBytes(done)}</div>
    </div>
  );
}

/**
 * Подключить готовый WACZ, снятый другим сервисом (ArchiveWeb.page, Browsertrix…): с компьютера в хранилище сервера
 * (только при выделенной квоте), по ссылке Google Диска, открытой «всем, у кого есть ссылка», или из папки своего
 * воркера (dsStalkerWorker, WorkerFiles.tsx): файл остаётся на компьютере, сервер читает его через туннель.
 */
function WaczAttachForm({ dossierId, itemId, store, onDone, onBusy, pdfAvailable }: {
  dossierId: string; itemId: string; store: ArchiveStoreView | null; onDone: () => void; onBusy: (busy: boolean) => void;
  /** Служба архивации умеет PDF из WACZ: галочка «Сразу сделать PDF». */
  pdfAvailable: boolean;
}) {
  const utils = trpc.useUtils();
  const okStore = store?.state === 'ok' ? store : null;
  const serverOk = !!okStore;
  const [source, setSource] = useState<AttachSource>(serverOk ? 'upload' : 'drive-link');
  const [file, setFile] = useState<File | null>(null);
  const [link, setLink] = useState('');
  const [wfile, setWfile] = useState<WorkerFilePick | null>(null);
  const [sent, setSent] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  const job = useWaczAttachJob(jobId);
  const start = trpc.siteArchive.attachDriveLink.useMutation();
  const startWorker = trpc.siteArchive.attachWorkerFile.useMutation();
  const cancelJob = trpc.siteArchive.attachCancel.useMutation();
  // Сразу после подключения — PDF главной страницы (служба архивации печатает её из WACZ).
  const [makePdf, setMakePdf] = useState(true);
  const [layout, setLayout] = useState<WaczPdfLayout>('a4');
  const [printing, setPrinting] = useState(false);
  const pdf = useWaczPdf(null);
  // «Отмена» нажата, пока сервер ещё заводит скачивание: его id ещё нет — отменяется, как только придёт.
  const dropped = useRef(false);
  // Страницу закрыли посреди загрузки файла — она прерывается.
  useEffect(() => () => ctrl.current?.abort(), []);

  const free = okStore ? Math.max(0, okStore.quota - okStore.used) : 0;
  const fileProblem = !file ? null
    : !/\.wacz$/i.test(file.name) ? t('Нужен файл .wacz')
    : file.size > WACZ_ATTACH_MAX_BYTES ? t('Файл {size} — больше {max}', { size: fmtBytes(file.size), max: fmtBytes(WACZ_ATTACH_MAX_BYTES) })
    : file.size > free ? t('Файл {size} не помещается в вашу квоту на сервере: свободно {free}', { size: fmtBytes(file.size), free: fmtBytes(free) })
    : null;
  const linkOk = !!parsePublicDriveLink(link);
  const uploading = sent !== null;
  // Файл отправлен целиком: сервер досчитывает и проверяет его, отменить это уже нельзя.
  const sentAll = uploading && !!file && sent >= file.size;
  const downloading = !!jobId || start.isPending || startWorker.isPending;
  // Служба печати принимает WACZ до гигабайта, а из папки воркера подключаются и файлы крупнее.
  const pdfTooBig = source === 'worker' && !!wfile && wfile.size > WACZ_ATTACH_MAX_BYTES;
  const wantPdf = makePdf && !pdfTooBig;
  const wfileProblem = wfile && wfile.size > WORKER_WACZ_MAX_BYTES ? t('Файл {size} — больше {max}', { size: fmtBytes(wfile.size), max: fmtBytes(WORKER_WACZ_MAX_BYTES) }) : null;
  const busy = uploading || downloading || printing;

  const refresh = () => {
    void utils.dossiers.get.invalidate({ id: dossierId });
    void utils.userStorage.status.invalidate();
  };

  /** Архив подключён; ответ — пошла ли за ним печать PDF (окно тогда остаётся занятым). */
  const finish = (archiveId: string | null): boolean => {
    refresh();
    toast(t('Готовый WACZ подключён к ссылке'));
    if (!wantPdf || !archiveId) {
      onDone();
      return false;
    }
    onBusy(true);
    setPrinting(true);
    pdf.start(layout, { dossierId, itemId, archiveId });
    return true;
  };

  // Печать PDF не запустилась (занято, нет прав) — архив уже подключён, окно закрывается с сообщением.
  useEffect(() => {
    if (!printing || !pdf.error) return;
    toast(t('PDF из WACZ не сделан: {reason}', { reason: errorText(pdf.error) }));
    setPrinting(false);
    onBusy(false);
    onDone();
  }, [pdf.error]); // eslint-disable-line react-hooks/exhaustive-deps

  // Скачивание по ссылке Диска закончилось.
  const settled = job && job.state !== 'running' ? job : null;
  useEffect(() => {
    if (!settled) return;
    onBusy(false);
    setJobId(null);
    if (settled.state === 'done') finish(settled.archiveId);
    else if (settled.error !== 'ARCHIVE_CANCELLED') setError(codeText(settled.error ?? 'ARCHIVE_ATTACH_FAILED'));
  }, [settled?.id, settled?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async () => {
    setError(null);
    onBusy(true);
    if (source === 'upload') {
      const c = new AbortController();
      ctrl.current = c;
      setSent(0);
      let printingNext = false;
      try {
        printingNext = finish(await uploadWacz(dossierId, itemId, file!, setSent, c.signal));
      } catch (e) {
        const code = (e as Error).message;
        // Отмена могла опоздать: если файл уже был у сервера целиком, он подключён.
        if ((e as Error).name === 'AbortError') refresh();
        else {
          setError(code === 'NET' ? t('Файл не удалось загрузить на сервер — проверьте соединение')
            : /^HTTP_\d+$/.test(code) ? t('Сервер не принял файл (ответ HTTP {status})', { status: code.slice(5) })
            : codeText(code));
        }
      } finally {
        setSent(null);
        ctrl.current = null;
        if (!printingNext) onBusy(false);
      }
      return;
    }
    dropped.current = false;
    try {
      const v = source === 'worker'
        ? await startWorker.mutateAsync({ dossierId, itemId, workerId: wfile!.workerId, path: wfile!.path })
        : await start.mutateAsync({ dossierId, itemId, link: link.trim() });
      if (dropped.current) {
        cancelJob.mutate({ id: v.id });
        onBusy(false);
        return;
      }
      setJobId(v.id);
    } catch (e) {
      setError(errorText(e));
      onBusy(false);
    }
  };

  const cancel = () => {
    if (ctrl.current) ctrl.current.abort();
    else if (jobId) cancelJob.mutate({ id: jobId });
    else if (start.isPending || startWorker.isPending) dropped.current = true;
  };

  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <Field group label={t('Откуда')} hint={t('WACZ, снятый другим сервисом: ArchiveWeb.page, Browsertrix, Webrecorder и т. п.')}>
        <div className="space-y-3">
          <TargetOption checked={source === 'upload'} disabled={!serverOk || busy} onPick={() => setSource('upload')} title={t('С компьютера — на сервер')}>
            {okStore
              ? t('в счёт квоты: занято {used} из {quota}', { used: fmtBytes(okStore.used), quota: fmtBytes(okStore.quota) })
              : store?.state === 'off' ? t('хранилище на сервере не настроено') : t('нужна квота на сервере — её выдаёт администратор')}
          </TargetOption>
          {source === 'upload' && serverOk && (
            <div className="space-y-2 pl-6">
              <FilePicker accept=".wacz" disabled={busy} onFiles={(f) => { setFile(f[0] ?? null); setError(null); }} />
              {fileProblem && <WarnNote>{fileProblem}</WarnNote>}
            </div>
          )}
          <TargetOption checked={source === 'drive-link'} disabled={busy} onPick={() => { setSource('drive-link'); setFile(null); }} title={t('Ссылка Google Диска, доступная всем')}>
            {t('файл остаётся на том Диске; если владелец закроет доступ или удалит его, архив перестанет открываться')}
          </TargetOption>
          {source === 'drive-link' && (
            <div className="space-y-2 pl-6">
              <Input
                value={link}
                disabled={busy}
                onChange={(e) => { setLink(e.target.value); setError(null); }}
                placeholder="https://drive.google.com/file/d/…/view?usp=sharing"
                className="w-full"
              />
              {link.trim() && !linkOk && <WarnNote>{t('Это не ссылка на файл Google Диска')}</WarnNote>}
            </div>
          )}
          <TargetOption checked={source === 'worker'} disabled={busy} onPick={() => { setSource('worker'); setFile(null); setError(null); }} title={t('Из папки файлов воркера')}>
            {t('файл остаётся на компьютере с dsStalkerWorker; архив открывается, пока воркер на связи')}
          </TargetOption>
          {source === 'worker' && (
            <div className="space-y-2 pl-6">
              <WorkerFilePicker accept={/\.wacz$/i} value={wfile} onChange={(v) => { setWfile(v); setError(null); }} disabled={busy} />
              {wfile && <div className="truncate font-mono text-xs text-mint" title={wfile.path}>{wfile.path} · {fmtBytes(wfile.size)}</div>}
              {wfileProblem && <WarnNote>{wfileProblem}</WarnNote>}
            </div>
          )}
        </div>
      </Field>
      {pdfAvailable && (
        <div className="space-y-3">
          <Check checked={wantPdf} onChange={setMakePdf} disabled={busy || pdfTooBig}>
            {t('Сразу сделать PDF главной страницы')}
            <span className="block text-xs text-mute">{t('служба архивации откроет страницу из WACZ без выхода в интернет и напечатает её; PDF — в вашу квоту на сервере или на ваш Google Диск')}</span>
          </Check>
          {pdfTooBig && <div className="pl-6 text-xs text-warn">{t('PDF из этого файла не сделать: служба печатает WACZ не больше {max}', { max: fmtBytes(WACZ_ATTACH_MAX_BYTES) })}</div>}
          {wantPdf && <div className={`pl-6 ${busy ? 'pointer-events-none opacity-60' : ''}`}><LayoutField value={layout} onChange={setLayout} /></div>}
        </div>
      )}
      {uploading && <Bar done={sent} total={file?.size ?? null} />}
      {sentAll && <div className="text-xs text-dim">{t('Файл отправлен — сервер проверяет его…')}</div>}
      {downloading && source === 'drive-link' && job && <><div className="text-xs text-dim">{t('Сервер скачивает файл с Google Диска и проверяет его…')}</div><Bar done={job.bytes} total={job.total} /></>}
      {downloading && source === 'worker' && <div className="text-xs text-dim"><Spinner /> {t('Воркер считает sha256 файла, сервер проверяет WACZ на месте — большой файл займёт до минуты…')}</div>}
      {error && <WarnNote>{error}</WarnNote>}
      <div className="flex justify-end gap-2">
        {busy && !printing && !sentAll && <Button type="button" onClick={cancel}>{t('Отмена')}</Button>}
        <Button
          type="submit"
          variant="primary"
          disabled={busy || (source === 'upload' ? !serverOk || !file || !!fileProblem : source === 'worker' ? !wfile || !!wfileProblem : !linkOk)}
        >
          {busy ? <Spinner /> : <Link2 size={13} />} {t('Подключить')}
        </Button>
      </div>
      <WaczPdfProgress
        pdf={pdf}
        onEnd={(v) => {
          if (v.state === 'failed' && v.error !== 'ARCHIVE_CANCELLED') toast(t('PDF из WACZ не сделан: {reason}', { reason: codeText(v.error ?? 'WACZ_PDF_FAILED') }));
          setPrinting(false);
          onBusy(false);
          onDone();
        }}
      />
    </form>
  );
}

/** «Открыть с сервера» при нескольких каналах выхода: сначала выбор канала. */
export function PreviewStartDialog({ url, channel, onClose, onStart, busy }: {
  url: string | null; channel: ChannelChoice; onClose: () => void; onStart: (channel: string | undefined) => void; busy: boolean;
}) {
  return (
    <Dialog open={!!url} onOpenChange={(v) => !v && onClose()} title={t('Открыть с сервера')}>
      {url && (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            onStart(channel.value);
          }}
        >
          <div className="truncate font-mono text-xs text-mint" title={url}>{url}</div>
          <ChannelField choice={channel} />
          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={busy}><Eye size={13} /> {t('Открыть')}</Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/**
 * Просмотр WACZ «как в браузере»: плеер на своём поддомене ([site-archive] player-url) во фрейме. Архивный JS
 * исполняется там, на чужом origin, — к сессии сайта у него доступа нет; ссылка с токеном живёт ограниченное время.
 */
export function ArchiveViewerDialog({ view, onClose }: { view: { url: string; title: string; live?: boolean } | null; onClose: () => void }) {
  return (
    // stacked — поверх окна итога архива, из которого его открывают.
    <Dialog open={!!view} onOpenChange={(v) => !v && onClose()} title={view?.title ?? ''} width="max-w-[min(96vw,1600px)]" stacked>
      {view && (
        <div className="space-y-2">
          <iframe
            src={view.url}
            title={view.title}
            className="h-[78vh] w-full rounded-lg border border-line bg-bg"
            // Плееру нужны скрипты и свой origin (service worker); остальное — нет.
            sandbox="allow-scripts allow-same-origin allow-downloads"
            referrerPolicy="no-referrer"
            allow=""
          />
          <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-mute">
            <span>
              {view.live
                ? t('Страница загружена с сервера и открыта в изолированном плеере. Это снимок: ссылки работают, только если попали в него. Файлы удалятся при закрытии окна.')
                : t('Архивная страница открыта в изолированном плеере: её скрипты не видят сайт и не выходят в интернет.')}
            </span>
            <a href={view.url} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 text-mint hover:underline">
              <ExternalLink size={11} /> {t('в новой вкладке')}
            </a>
          </div>
        </div>
      )}
    </Dialog>
  );
}
