import { useState } from 'react';
import { Pencil, Plus, RefreshCw, Shuffle } from 'lucide-react';
import { parseVkToken, VK_NOTE_MAX, type VkTokenView } from '@ft/shared';
import { Button, ConfirmDeleteBtn, Dialog, Empty, Field, Input, Spinner, Tag, Textarea } from '../../components/ui.tsx';
import { tableCls } from '../../lib/listView.ts';
import { trpc } from '../../lib/trpc.ts';
import { ago, fmtDate } from '../../lib/format.ts';
import { errorText } from '../../lib/errors.ts';
import { toast } from '../../lib/toast.ts';
import { locale, t, tn } from '../../lib/i18n.ts';

// «Настройки» → «Нативные токены API VK»: пул токенов пользователей VK для обращений сервера к api.vk.com.
// Значение токена сервер обратно не отдаёт — в таблице только его начало и конец; заменить можно, прочитать нельзя.
// Запросы к VK идут через пул сервера (ротация, лимит частоты на токен, реакции на коды флуда): колонка
// «Использование» показывает его счётчики с запуска сервера, «Пробный запрос» — каким токеном ушёл запрос.

/** Причина «проверить не удалось» на нашей стороне (не ответ VK). */
const LOCAL_ERRORS: Record<string, string> = {
  NET: 'нет связи с API VK',
  TIMEOUT: 'VK не ответил вовремя',
  PARSE: 'непонятный ответ API VK',
};

type Editing = { mode: 'add' } | { mode: 'edit'; token: VkTokenView };

export function VkTokens() {
  const utils = trpc.useUtils();
  // Счётчики использования меняются без участия страницы — таблица обновляется сама.
  const list = trpc.admin.vkTokens.list.useQuery(undefined, { refetchInterval: 15_000 });
  const probe = trpc.admin.vkTokens.probe.useMutation({
    onSuccess: (r) => {
      toast(t('Ответ получен токеном {mask} за {ms} мс', { mask: r.tokenMask, ms: r.ms }));
      void utils.admin.vkTokens.list.invalidate();
    },
    onError: (e) => {
      toast(errorText(e), 'error');
      void utils.admin.vkTokens.list.invalidate();
    },
  });
  const [editing, setEditing] = useState<Editing | null>(null);
  // Какие строки сейчас проверяются (по кнопке строки или «Проверить все»).
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());

  const put = (row: VkTokenView) => utils.admin.vkTokens.list.setData(undefined, (old) => old?.map((x) => (x.id === row.id ? row : x)));
  const update = trpc.admin.vkTokens.update.useMutation({ onSuccess: put, onError: (e) => toast(errorText(e), 'error') });
  const remove = trpc.admin.vkTokens.remove.useMutation({
    onSuccess: () => void utils.admin.vkTokens.list.invalidate(),
    onError: (e) => toast(errorText(e), 'error'),
  });

  // Проверки идут по очереди: «Проверить все» не должно слать в VK пачку одновременных запросов.
  async function check(ids: string[]) {
    setChecking((s) => new Set([...s, ...ids]));
    for (const id of ids) {
      try {
        put(await utils.client.admin.vkTokens.check.mutate({ id }));
      } catch (e) {
        toast(errorText(e), 'error');
      }
      setChecking((s) => new Set([...s].filter((x) => x !== id)));
    }
  }

  const rows = list.data ?? [];
  const busy = checking.size > 0;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <p className="max-w-3xl flex-1 text-sm text-dim">
          {t('Токены пользователей VK, с которыми сервер обращается к API VK (api.vk.com). После сохранения значение токена не показывается — только его начало и конец. Проверка — запрос users.get: действующий токен отвечает своим владельцем. Запросы расходятся по токенам по очереди, не чаще лимита VK на каждый; токен, которому VK ответил капчей или отказом, выводится из работы.')}
        </p>
        <Button size="sm" disabled={probe.isPending || !rows.length} onClick={() => probe.mutate()} title={t('Запрос users.get через пул токенов: показывает, каким токеном он ушёл')}>
          <Shuffle size={14} /> {t('Пробный запрос')}
        </Button>
        <Button size="sm" disabled={busy || !rows.length} onClick={() => void check(rows.map((r) => r.id))}>
          <RefreshCw size={14} /> {t('Проверить все')}
        </Button>
        <Button variant="primary" size="sm" onClick={() => setEditing({ mode: 'add' })}>
          <Plus size={14} /> {t('Добавить токен')}
        </Button>
      </div>

      {list.isLoading && <Spinner />}
      {list.error && <Empty>{errorText(list.error)}</Empty>}
      {list.data?.length === 0 && <Empty>{t('Токенов нет')}</Empty>}

      {!!rows.length && (
        <>
          <div className="font-mono text-xs text-mute">
            {rows.length} {tn(rows.length, 'токен|токена|токенов')} · {t('в работе: {n}', { n: rows.filter(inWork).length })}
          </div>
          <div className={tableCls.wrap}>
            <table className={tableCls.table}>
              <thead>
                <tr>
                  <th className={tableCls.th}>{t('Токен')}</th>
                  <th className={tableCls.th}>{t('Примечание')}</th>
                  <th className={tableCls.th}>{t('Владелец в VK')}</th>
                  <th className={tableCls.th}>{t('Состояние')}</th>
                  <th className={tableCls.th}>{t('Использование')}</th>
                  <th className={tableCls.th}>{t('Включён')}</th>
                  <th className={tableCls.th} />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={`border-b border-line-soft last:border-0 ${r.enabled ? '' : 'opacity-60'}`}>
                    <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs`} title={t('Добавлен {date}', { date: fmtDate(r.createdAt, true) })}>{r.tokenMask}</td>
                    <td className={`${tableCls.td} max-w-xs break-words`}>{r.note || <span className="text-mute">—</span>}</td>
                    <td className={tableCls.td}><Owner row={r} /></td>
                    <td className={tableCls.td}>{checking.has(r.id) ? <Spinner /> : <State row={r} />}</td>
                    <td className={tableCls.td}><Usage row={r} /></td>
                    <td className={tableCls.td}>
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        disabled={update.isPending}
                        onChange={(e) => update.mutate({ id: r.id, enabled: e.target.checked })}
                        aria-label={t('Включён')}
                        className="cursor-pointer accent-[var(--color-mint)]"
                      />
                    </td>
                    <td className={`${tableCls.td} whitespace-nowrap`}>
                      <div className="flex items-center justify-end gap-2.5">
                        <IconBtn title={t('Проверить')} disabled={checking.has(r.id)} onClick={() => void check([r.id])}><RefreshCw size={14} /></IconBtn>
                        <IconBtn title={t('Изменить')} onClick={() => setEditing({ mode: 'edit', token: r })}><Pencil size={14} /></IconBtn>
                        <ConfirmDeleteBtn onConfirm={() => remove.mutate({ id: r.id })} className="!ml-0 !opacity-100" />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* key — каждое открытие окна начинается с чистых полей. */}
      {editing && <TokenDialog key={editing.mode === 'edit' ? editing.token.id : 'add'} editing={editing} onClose={() => setEditing(null)} />}
    </section>
  );
}

/** Берёт ли пул токен в работу: включён и не выведен из неё ответом VK. Не проверявшийся — берёт. */
const inWork = (r: VkTokenView) => r.enabled && r.checkState !== 'invalid' && r.checkState !== 'captcha' && r.checkState !== 'validation';

/** Счётчики пула с запуска сервера: запросы, пауза по частоте, исключённые методы. */
function Usage({ row }: { row: VkTokenView }) {
  const u = row.usage;
  if (!u.requests && !u.pausedUntil && !u.holds.length) return <span className="text-mute">—</span>;
  return (
    <div className="space-y-1 font-mono text-[11px]">
      <div className="whitespace-nowrap text-dim">
        {u.requests} {tn(u.requests, 'запрос|запроса|запросов')}
        {u.lastUsedAt && <span className="ml-2 text-mute" title={fmtDate(u.lastUsedAt, true)}>{ago(u.lastUsedAt)}</span>}
      </div>
      {u.pausedUntil && <div className="text-warn">{t('пауза по частоте до {time}', { time: clock(u.pausedUntil) })}</div>}
      {u.holds.map((h) => (
        <div key={h.method} className="text-warn" title={h.code === 29 ? t('Достигнут лимит VK на число вызовов метода') : t('VK: слишком много однотипных действий')}>
          {t('{method} исключён до {time} (код {n})', { method: h.method, time: fmtDate(h.until, true), n: h.code })}
        </div>
      ))}
    </div>
  );
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function IconBtn({ title, onClick, disabled, children }: { title: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className="grid size-6 cursor-pointer place-items-center rounded text-mute transition hover:bg-mint/5 hover:text-mint disabled:cursor-default disabled:opacity-40"
    >
      {children}
    </button>
  );
}

function Owner({ row }: { row: VkTokenView }) {
  if (!row.vkUserId) {
    // Действующий токен без владельца — ключ сообщества или сервисный ключ приложения.
    return <span className="text-mute">{row.checkState === 'ok' ? t('нет (ключ сообщества или приложения)') : '—'}</span>;
  }
  return (
    <a href={`https://vk.com/id${row.vkUserId}`} target="_blank" rel="noreferrer noopener" className="hover:text-mint">
      <span className="font-semibold">{row.vkUserName ?? `id${row.vkUserId}`}</span>
      <span className="ml-2 font-mono text-xs text-mute">id{row.vkUserId}</span>
    </a>
  );
}

function State({ row }: { row: VkTokenView }) {
  if (!row.checkState) return <Tag tone="dim" className="whitespace-nowrap">{t('не проверялся')}</Tag>;
  const local = row.checkError ? LOCAL_ERRORS[row.checkError] : undefined;
  // Текст VK (error_msg) — на английском, как пришёл; свои причины переводятся.
  const detail = row.checkState === 'ok' ? null : local ? t(local) : row.checkError;
  // Капчу и валидацию проходит владелец аккаунта в самом VK; вернуть токен в работу — кнопка «Проверить».
  const manual = row.checkState === 'captcha' || row.checkState === 'validation';
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {row.checkState === 'ok' && <Tag className="whitespace-nowrap">{t('действует')}</Tag>}
        {row.checkState === 'invalid' && <Tag tone="danger" className="whitespace-nowrap">{t('не действует')}</Tag>}
        {row.checkState === 'error' && <Tag tone="warn" className="whitespace-nowrap">{t('проверить не удалось')}</Tag>}
        {row.checkState === 'captcha' && <Tag tone="danger" className="whitespace-nowrap">{t('нужна капча')}</Tag>}
        {row.checkState === 'validation' && <Tag tone="danger" className="whitespace-nowrap">{t('нужна валидация')}</Tag>}
        {row.checkedAt && <span className="whitespace-nowrap font-mono text-[11px] text-mute" title={fmtDate(row.checkedAt, true)}>{ago(row.checkedAt)}</span>}
      </div>
      {(detail || row.checkCode !== null) && (
        <div className="max-w-sm break-words font-mono text-[11px] text-dim">
          {row.checkCode !== null && <span className="text-mute">{t('код {n}', { n: row.checkCode })}{detail ? ': ' : ''}</span>}
          {detail}
        </div>
      )}
      {manual && <div className="max-w-sm text-[11px] text-dim">{t('Токен выведен из работы. Войдите в этот аккаунт VK, выполните требование и нажмите «Проверить».')}</div>}
    </div>
  );
}

function TokenDialog({ editing, onClose }: { editing: Editing; onClose: () => void }) {
  const utils = trpc.useUtils();
  const current = editing.mode === 'edit' ? editing.token : null;
  const [token, setToken] = useState('');
  const [note, setNote] = useState(current?.note ?? '');
  const [enabled, setEnabled] = useState(current?.enabled ?? true);

  const done = (row: VkTokenView) => {
    void utils.admin.vkTokens.list.invalidate();
    onClose();
    if (row.checkState === 'invalid' || row.checkState === 'captcha' || row.checkState === 'validation') toast(t('Токен сохранён, но VK его не принимает'), 'error');
    else if (row.checkState === 'error') toast(t('Токен сохранён, но проверить его не удалось'), 'error');
  };
  const create = trpc.admin.vkTokens.create.useMutation({ onSuccess: done });
  const update = trpc.admin.vkTokens.update.useMutation({ onSuccess: done });
  const pending = create.isPending || update.isPending;
  const error = create.error ?? update.error;

  const typed = token.trim();
  const parsed = typed ? parseVkToken(typed) : null;
  const bad = !!typed && !parsed;
  // При правке пустое поле токена — «не менять».
  const ready = !bad && !pending && (current ? true : !!parsed);

  function submit() {
    if (!ready) return;
    if (current) update.mutate({ id: current.id, token: parsed ?? undefined, note, enabled });
    else if (parsed) create.mutate({ token: parsed, note, enabled });
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={current ? t('Токен API VK') : t('Новый токен API VK')} wide>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field
          label={t('Токен')}
          hint={current
            ? t('Сейчас: {mask}. Оставьте поле пустым, чтобы не менять токен.', { mask: current.tokenMask })
            : t('access_token пользователя VK. Можно вставить адрес целиком — токен будет взят из access_token=…')}
        >
          <Textarea
            autoFocus
            rows={3}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            className="font-mono text-xs"
          />
        </Field>
        {bad && <div className="font-mono text-xs text-danger">{t('Не похоже на токен VK: ожидается строка из латинских букв, цифр и знаков . _ - без пробелов')}</div>}
        <Field label={t('Примечание')} hint={t('Чей аккаунт, откуда токен')}>
          <Input value={note} maxLength={VK_NOTE_MAX} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="accent-[var(--color-mint)]" />
          {t('Включён — токен можно использовать')}
        </label>
        {error && <div className="font-mono text-xs text-danger">{errorText(error)}</div>}
        <div className="flex items-center justify-end gap-3">
          {pending && <span className="flex items-center gap-2 text-xs text-dim"><Spinner /> {t('Проверяем токен в VK…')}</span>}
          <Button type="submit" variant="primary" disabled={!ready}>{current ? t('Сохранить') : t('Добавить')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
