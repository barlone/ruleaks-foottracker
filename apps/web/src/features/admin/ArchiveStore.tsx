import { useState } from 'react';
import { Ban, HardDrive, RotateCcw, Save } from 'lucide-react';
import type { ArchiveStoreAdminView, ArchiveStoreSettings } from '@ft/shared';
import { Button, Dialog, Empty, Field, Input, Spinner, Tag, WarnNote } from '../../components/ui.tsx';
import { tableCls } from '../../lib/listView.ts';
import { trpc } from '../../lib/trpc.ts';
import { ago, fmtBytes, fmtDate } from '../../lib/format.ts';
import { errorText } from '../../lib/errors.ts';
import { toast } from '../../lib/toast.ts';
import { t, tn } from '../../lib/i18n.ts';

// «Настройки» → «Хранилище файлов»: архивы страниц и большие медиафайлы досье, сохранённые на самом сервере ([userstorage] store-dir).
// Общие настройки (квота по умолчанию, общий предел, запас свободного места) и квоты пользователей. Квота по
// умолчанию 0 — хранение запрещено всем, кому не выдана своя квота. Уменьшение квоты ниже занятого ничего не
// удаляет: пользователь лишь не может сохранять новое.

const MB = 1024 ** 2;
const GB = 1024 ** 3;

/** Число из поля ввода (запятая или точка) → байты; null — не число или меньше нуля. */
function toBytes(text: string, unit: number): number | null {
  const n = Number(text.trim().replace(',', '.'));
  return text.trim() !== '' && Number.isFinite(n) && n >= 0 ? Math.round(n * unit) : null;
}

/** Байты → число для поля ввода, без лишних нулей. */
const fromBytes = (bytes: number, unit: number) => String(Math.round((bytes / unit) * 100) / 100);

export function ArchiveStore() {
  const utils = trpc.useUtils();
  const view = trpc.admin.archiveStore.get.useQuery(undefined, { refetchInterval: 30_000 });
  const put = (v: ArchiveStoreAdminView) => utils.admin.archiveStore.get.setData(undefined, v);
  const setQuota = trpc.admin.archiveStore.setQuota.useMutation({
    onSuccess: (r) => {
      put(r.view);
      toast(t('Квота изменена: {n}', { n: r.changed }));
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [asking, setAsking] = useState(false);

  if (view.isLoading) return <div className="py-10 text-center"><Spinner className="size-5" /></div>;
  if (view.error) return <Empty>{errorText(view.error)}</Empty>;
  const data = view.data;
  if (!data) return null;

  const chosen = data.users.filter((u) => picked.has(u.userId));
  const ids = chosen.map((u) => u.userId);
  const all = data.users.length > 0 && chosen.length === data.users.length;
  const toggle = (id: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const limit = data.settings.totalLimit;
  const share = limit > 0 ? Math.min(100, (data.used / limit) * 100) : 0;

  return (
    <section className="space-y-5">
      <p className="max-w-3xl text-sm text-dim">
        {t('Файлы, которые пользователи хранят на самом сервере: архивы страниц и медиафайлы досье больше 1 МБ. Место списывается на того, кто сохранил файл; квоту выдаёт администратор. Без квоты пункт «На сервере» у пользователя виден, но выключен, а большие медиафайлы не принимаются.')}
      </p>
      {!data.available && <WarnNote>{t('Каталог хранилища не задан ([userstorage] store-dir в config.ini) — сохранять на сервере нельзя, квоты можно настроить заранее.')}</WarnNote>}

      <div className="rounded-2xl border border-line bg-panel px-4 py-3">
        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
          <span className="inline-flex items-center gap-2 font-semibold"><HardDrive size={15} className="text-mint" /> {t('Занято')}: {fmtBytes(data.used)}{limit > 0 && <> {t('из {limit}', { limit: fmtBytes(limit) })}</>}</span>
          <span className="font-mono text-xs text-mute">{data.files} {tn(data.files, 'файл|файла|файлов')}</span>
          {data.disk && (
            <span className="font-mono text-xs text-mute">{t('на томе свободно {free} из {total}', { free: fmtBytes(data.disk.free), total: fmtBytes(data.disk.total) })}</span>
          )}
          {view.isFetching && <Spinner />}
        </div>
        {limit > 0 && (
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line">
            <div className={share >= 90 ? 'h-full bg-danger' : 'h-full bg-mint'} style={{ width: `${share}%` }} />
          </div>
        )}
      </div>

      {/* key — форма берёт значения с сервера заново после сохранения */}
      <SettingsForm key={JSON.stringify(data.settings)} settings={data.settings} onSaved={put} />

      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto text-lg font-bold">{t('Квоты пользователей')}</h2>
          <Button size="sm" disabled={!ids.length || setQuota.isPending} onClick={() => setAsking(true)}>
            <HardDrive size={14} /> {ids.length ? t('Задать квоту: {n}', { n: ids.length }) : t('Задать квоту')}
          </Button>
          <Button size="sm" variant="ghost" disabled={!ids.length || setQuota.isPending} onClick={() => setQuota.mutate({ userIds: ids, bytes: 0 })} title={t('Квота 0: сохранять на сервере нельзя, уже сохранённое остаётся')}>
            <Ban size={14} /> {t('Запретить')}
          </Button>
          <Button size="sm" variant="ghost" disabled={!ids.length || setQuota.isPending} onClick={() => setQuota.mutate({ userIds: ids, bytes: null })} title={t('Убрать свою квоту: действует квота по умолчанию')}>
            <RotateCcw size={14} /> {t('По умолчанию')}
          </Button>
        </div>
        {!data.users.length && <Empty>{t('Пользователей пока нет')}</Empty>}
        {!!data.users.length && (
          <div className={tableCls.wrap}>
            <table className={tableCls.table}>
              <thead>
                <tr>
                  <th className={`${tableCls.th} w-8`}>
                    <input
                      type="checkbox"
                      checked={all}
                      onChange={() => setPicked(all ? new Set() : new Set(data.users.map((u) => u.userId)))}
                      title={all ? t('Снять все отметки') : t('Отметить всех')}
                      className="cursor-pointer accent-[var(--color-mint)]"
                    />
                  </th>
                  <th className={tableCls.th}>{t('Пользователь')}</th>
                  <th className={tableCls.th}>Telegram ID</th>
                  <th className={tableCls.th}>{t('Квота')}</th>
                  <th className={tableCls.th}>{t('Занято')}</th>
                  <th className={tableCls.th}>{t('Файлов')}</th>
                  <th className={tableCls.th}>{t('Последнее сохранение')}</th>
                </tr>
              </thead>
              <tbody>
                {data.users.map((u) => {
                  const quota = u.quota ?? data.settings.defaultQuota;
                  const over = u.used > quota;
                  return (
                    <tr key={u.userId} className="border-b border-line-soft last:border-0">
                      <td className={`${tableCls.td} w-8`}>
                        <input
                          type="checkbox"
                          checked={picked.has(u.userId)}
                          onChange={() => toggle(u.userId)}
                          aria-label={t('Отметить пользователя')}
                          className="cursor-pointer accent-[var(--color-mint)]"
                        />
                      </td>
                      <td className={tableCls.td}>
                        <span className="font-semibold">{u.displayName}</span>
                        {u.username && <span className="ml-2 font-mono text-xs text-mute">@{u.username}</span>}
                      </td>
                      <td className={`${tableCls.td} font-mono text-xs text-dim`}>{u.tgId}</td>
                      <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs`}>
                        {quota > 0 ? fmtBytes(quota) : <Tag tone="dim">{t('запрещено')}</Tag>}
                        {u.quota === null && <span className="ml-2 text-mute">{t('по умолчанию')}</span>}
                      </td>
                      <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs ${over ? 'text-danger' : ''}`} title={over ? t('Занято больше квоты: новое не сохраняется, сохранённое остаётся') : undefined}>
                        {u.used ? fmtBytes(u.used) : <span className="text-mute">—</span>}
                      </td>
                      <td className={`${tableCls.td} font-mono text-xs`}>{u.files || <span className="text-mute">—</span>}</td>
                      <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs text-mute`} title={u.lastAt ? fmtDate(u.lastAt, true) : undefined}>{u.lastAt ? ago(u.lastAt) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {asking && (
        <QuotaDialog
          count={ids.length}
          busy={setQuota.isPending}
          onClose={() => setAsking(false)}
          onSet={(bytes) => setQuota.mutate({ userIds: ids, bytes }, { onSuccess: () => setAsking(false) })}
        />
      )}
    </section>
  );
}

function SettingsForm({ settings, onSaved }: { settings: ArchiveStoreSettings; onSaved: (v: ArchiveStoreAdminView) => void }) {
  const [quota, setQuota] = useState(fromBytes(settings.defaultQuota, MB));
  const [limit, setLimit] = useState(fromBytes(settings.totalLimit, GB));
  const [free, setFree] = useState(fromBytes(settings.minFree, GB));
  const save = trpc.admin.archiveStore.setSettings.useMutation({
    onSuccess: (v) => {
      onSaved(v);
      toast(t('Настройки хранилища сохранены'));
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const next = { defaultQuota: toBytes(quota, MB), totalLimit: toBytes(limit, GB), minFree: toBytes(free, GB) };
  const valid = next.defaultQuota !== null && next.totalLimit !== null && next.minFree !== null;
  const changed = next.defaultQuota !== settings.defaultQuota || next.totalLimit !== settings.totalLimit || next.minFree !== settings.minFree;
  return (
    <form
      className="grid max-w-4xl items-start gap-4 md:grid-cols-[1fr_1fr_1fr_auto]"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) save.mutate(next as ArchiveStoreSettings);
      }}
    >
      <Field label={t('Квота по умолчанию, МБ')} hint={t('Для пользователей без своей квоты. 0 — хранение на сервере запрещено, пока вы не разрешите.')}>
        <Input inputMode="decimal" value={quota} onChange={(e) => setQuota(e.target.value)} />
      </Field>
      <Field label={t('Общий предел, ГБ')} hint={t('Сколько все файлы вместе могут занять. 0 — без предела.')}>
        <Input inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} />
      </Field>
      <Field label={t('Запас на томе, ГБ')} hint={t('Файл не сохраняется, если после него на томе останется меньше.')}>
        <Input inputMode="decimal" value={free} onChange={(e) => setFree(e.target.value)} />
      </Field>
      <Button type="submit" variant="primary" className="md:mt-6" disabled={!valid || !changed || save.isPending}>
        {save.isPending ? <Spinner /> : <Save size={14} />} {t('Сохранить')}
      </Button>
    </form>
  );
}

/** Своя квота отмеченным пользователям, в мегабайтах. */
function QuotaDialog({ count, busy, onClose, onSet }: { count: number; busy: boolean; onClose: () => void; onSet: (bytes: number) => void }) {
  const [text, setText] = useState('500');
  const bytes = toBytes(text, MB);
  return (
    <Dialog open onOpenChange={(v) => !v && !busy && onClose()} title={t('Квота хранилища')}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (bytes !== null) onSet(bytes);
        }}
      >
        <div className="text-sm text-dim">{count} {tn(count, 'пользователь|пользователя|пользователей')}</div>
        <Field label={t('Квота, МБ')} hint={t('0 — запретить. Квота меньше уже занятого ничего не удаляет: пользователь не сможет сохранять новое.')}>
          <Input autoFocus inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>{t('Отмена')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={bytes === null || busy}>{busy ? <Spinner /> : <HardDrive size={14} />} {t('Задать квоту')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
