import { useState } from 'react';
import { Pencil, Plus, RefreshCw } from 'lucide-react';
import {
  FUNSTAT_NOTE_MAX, FUNSTAT_RATE_DEFAULT, FUNSTAT_RATE_MAX, funstatClaims, funstatExpired, funstatInWork, parseFunstatToken, type FunstatTokenView,
} from '@ft/shared';
import { Button, ConfirmDeleteBtn, Dialog, Empty, Field, Input, Spinner, Tag, Textarea } from '../../components/ui.tsx';
import { tableCls } from '../../lib/listView.ts';
import { trpc } from '../../lib/trpc.ts';
import { ago, fmtDate } from '../../lib/format.ts';
import { errorText } from '../../lib/errors.ts';
import { toast } from '../../lib/toast.ts';
import { locale, t, tn } from '../../lib/i18n.ts';
import { IconBtn } from './VkTokens.tsx';

// «Настройки» → «JWT токены FunStat»: пул токенов для обращений сервера к API FunStat (база комментариев Telegram).
// Устроена как таблица токенов VK; у токена свой лимит запросов в секунду и дата окончания.

/** Причина «проверить не удалось» на нашей стороне (не ответ FunStat). */
const LOCAL_ERRORS: Record<string, string> = {
  NET: 'нет связи с API FunStat',
  TIMEOUT: 'FunStat не ответил вовремя',
  PARSE: 'непонятный ответ API FunStat',
};

type Editing = { mode: 'add' } | { mode: 'edit'; token: FunstatTokenView };

export function FunstatTokens() {
  const utils = trpc.useUtils();
  // Счётчики использования меняются без участия страницы — таблица обновляется сама.
  const list = trpc.admin.funstatTokens.list.useQuery(undefined, { refetchInterval: 15_000 });
  const [editing, setEditing] = useState<Editing | null>(null);
  // Какие строки сейчас проверяются (по кнопке строки или «Проверить все»).
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());

  const put = (row: FunstatTokenView) => utils.admin.funstatTokens.list.setData(undefined, (old) => old?.map((x) => (x.id === row.id ? row : x)));
  const update = trpc.admin.funstatTokens.update.useMutation({ onSuccess: put, onError: (e) => toast(errorText(e), 'error') });
  const remove = trpc.admin.funstatTokens.remove.useMutation({
    onSuccess: () => void utils.admin.funstatTokens.list.invalidate(),
    onError: (e) => toast(errorText(e), 'error'),
  });

  async function check(ids: string[]) {
    setChecking((s) => new Set([...s, ...ids]));
    for (const id of ids) {
      try {
        put(await utils.client.admin.funstatTokens.check.mutate({ id }));
      } catch (e) {
        toast(errorText(e), 'error');
      }
      setChecking((s) => new Set([...s].filter((x) => x !== id)));
    }
  }

  const rows = list.data ?? [];

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <p className="max-w-3xl flex-1 text-sm text-dim">
          {t('Токены, с которыми сервер обращается к API FunStat — базе комментариев Telegram. После сохранения значение токена не показывается — только его конец. Запросы расходятся по токенам, каждым — не чаще его лимита в секунду; токен с истёкшей датой окончания или отвергнутый FunStat в работу не берётся. Проверка — бесплатный запрос.')}
        </p>
        <Button size="sm" disabled={checking.size > 0 || !rows.length} onClick={() => void check(rows.map((r) => r.id))}>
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
            {rows.length} {tn(rows.length, 'токен|токена|токенов')} · {t('в работе: {n}', { n: rows.filter((r) => funstatInWork(r)).length })}
          </div>
          <div className={tableCls.wrap}>
            <table className={tableCls.table}>
              <thead>
                <tr>
                  <th className={tableCls.th}>{t('Токен')}</th>
                  <th className={tableCls.th}>{t('Примечание')}</th>
                  <th className={tableCls.th}>{t('Лимит, запросов/с')}</th>
                  <th className={tableCls.th}>{t('Дата окончания')}</th>
                  <th className={tableCls.th}>{t('Состояние')}</th>
                  <th className={tableCls.th}>{t('Использование')}</th>
                  <th className={tableCls.th}>{t('Включён')}</th>
                  <th className={tableCls.th} />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={`border-b border-line-soft last:border-0 ${r.enabled ? '' : 'opacity-60'}`}>
                    <td className={`${tableCls.td} whitespace-nowrap font-mono text-xs`} title={t('Добавлен {date}', { date: fmtDate(r.createdAt, true) })}>
                      {r.tokenMask}
                      {r.uid && <div className="text-[11px] text-mute">uid {r.uid}</div>}
                    </td>
                    <td className={`${tableCls.td} max-w-xs break-words`}>{r.note || <span className="text-mute">—</span>}</td>
                    <td className={`${tableCls.td} font-mono text-xs`}>{r.rateLimit}</td>
                    <td className={tableCls.td}><Expires row={r} /></td>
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

function Expires({ row }: { row: FunstatTokenView }) {
  if (!row.expiresOn) return <span className="text-mute">—</span>;
  const [y, m, d] = row.expiresOn.split('-');
  return (
    <span className="flex items-center gap-2 whitespace-nowrap font-mono text-xs">
      {`${d}.${m}.${y}`}
      {funstatExpired(row.expiresOn) && <Tag tone="danger">{t('истёк')}</Tag>}
    </span>
  );
}

/** Счётчики пула с запуска сервера: запросы, баланс, пауза по частоте. */
function Usage({ row }: { row: FunstatTokenView }) {
  const u = row.usage;
  if (!u.requests) return <span className="text-mute">—</span>;
  return (
    <div className="space-y-1 font-mono text-[11px]">
      <div className="whitespace-nowrap text-dim">
        {u.requests} {tn(u.requests, 'запрос|запроса|запросов')}
        {u.lastUsedAt && <span className="ml-2 text-mute" title={fmtDate(u.lastUsedAt, true)}>{ago(u.lastUsedAt)}</span>}
      </div>
      {u.balance !== null && <div className="whitespace-nowrap text-dim">{t('баланс: {n}', { n: u.balance.toLocaleString(locale(), { maximumFractionDigits: 2 }) })}</div>}
      {u.pausedUntil && <div className="text-warn">{t('пауза по частоте до {time}', { time: new Date(u.pausedUntil).toLocaleTimeString(locale()) })}</div>}
    </div>
  );
}

function State({ row }: { row: FunstatTokenView }) {
  if (!row.checkState) return <Tag tone="dim" className="whitespace-nowrap">{t('не проверялся')}</Tag>;
  const local = row.checkError ? LOCAL_ERRORS[row.checkError] : undefined;
  // Текст FunStat — на английском, как пришёл; свои причины переводятся.
  const detail = local ? t(local) : row.checkError;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {row.checkState === 'ok' && <Tag className="whitespace-nowrap">{t('действует')}</Tag>}
        {row.checkState === 'invalid' && <Tag tone="danger" className="whitespace-nowrap">{t('не действует')}</Tag>}
        {row.checkState === 'error' && <Tag tone="warn" className="whitespace-nowrap">{t('проверить не удалось')}</Tag>}
        {row.checkedAt && <span className="whitespace-nowrap font-mono text-[11px] text-mute" title={fmtDate(row.checkedAt, true)}>{ago(row.checkedAt)}</span>}
      </div>
      {(detail || row.checkCode !== null) && (
        <div className="max-w-sm break-words font-mono text-[11px] text-dim">
          {row.checkCode !== null && <span className="text-mute">{t('код {n}', { n: row.checkCode })}{detail ? ': ' : ''}</span>}
          {detail}
        </div>
      )}
    </div>
  );
}

function TokenDialog({ editing, onClose }: { editing: Editing; onClose: () => void }) {
  const utils = trpc.useUtils();
  const current = editing.mode === 'edit' ? editing.token : null;
  const [token, setToken] = useState('');
  const [note, setNote] = useState(current?.note ?? '');
  const [rate, setRate] = useState(String(current?.rateLimit ?? FUNSTAT_RATE_DEFAULT));
  const [expiresOn, setExpiresOn] = useState(current?.expiresOn ?? '');
  const [enabled, setEnabled] = useState(current?.enabled ?? true);

  const done = (row: FunstatTokenView) => {
    void utils.admin.funstatTokens.list.invalidate();
    onClose();
    if (row.checkState === 'invalid') toast(t('Токен сохранён, но FunStat его не принимает'), 'error');
    else if (row.checkState === 'error') toast(t('Токен сохранён, но проверить его не удалось'), 'error');
  };
  const create = trpc.admin.funstatTokens.create.useMutation({ onSuccess: done });
  const update = trpc.admin.funstatTokens.update.useMutation({ onSuccess: done });
  const pending = create.isPending || update.isPending;
  const error = create.error ?? update.error;

  const parsed = token.trim() ? parseFunstatToken(token) : null;
  const bad = !!token.trim() && !parsed;
  const rateLimit = Number(rate);
  const badRate = !/^\d+$/.test(rate.trim()) || rateLimit < 1 || rateLimit > FUNSTAT_RATE_MAX;
  // При правке пустое поле токена — «не менять».
  const ready = !bad && !badRate && !pending && (current ? true : !!parsed);

  function typeToken(value: string) {
    setToken(value);
    // Срок записан в самом JWT: дата подставляется, её можно поправить.
    const next = parseFunstatToken(value);
    const exp = next && funstatClaims(next).expiresOn;
    if (exp) setExpiresOn(exp);
  }

  function submit() {
    if (!ready) return;
    const fields = { note, enabled, rateLimit, expiresOn: expiresOn || null };
    if (current) update.mutate({ id: current.id, token: parsed ?? undefined, ...fields });
    else if (parsed) create.mutate({ token: parsed, ...fields });
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={current ? t('JWT токен FunStat') : t('Новый JWT токен FunStat')} wide>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field
          label={t('Токен')}
          hint={current
            ? t('Сейчас: {mask}. Оставьте поле пустым, чтобы не менять токен.', { mask: current.tokenMask })
            : t('JWT для API FunStat, начинается с eyJ')}
        >
          <Textarea
            autoFocus
            rows={4}
            value={token}
            onChange={(e) => typeToken(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            className="font-mono text-xs"
          />
        </Field>
        {bad && <div className="font-mono text-xs text-danger">{t('Не похоже на JWT: ожидаются три части через точку, первая начинается с eyJ')}</div>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('Rate limit, запросов в секунду')} hint={t('От 1 до {n}', { n: FUNSTAT_RATE_MAX })}>
            <Input type="number" min={1} max={FUNSTAT_RATE_MAX} step={1} value={rate} onChange={(e) => setRate(e.target.value)} />
          </Field>
          <Field label={t('Дата окончания')} hint={t('Последний день работы (UTC). Подставляется из токена; пусто — без срока')}>
            <Input type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />
          </Field>
        </div>
        <Field label={t('Примечание')} hint={t('Чей аккаунт, откуда токен')}>
          <Input value={note} maxLength={FUNSTAT_NOTE_MAX} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="accent-[var(--color-mint)]" />
          {t('Включён — токен можно использовать')}
        </label>
        {error && <div className="font-mono text-xs text-danger">{errorText(error)}</div>}
        <div className="flex items-center justify-end gap-3">
          {pending && <span className="flex items-center gap-2 text-xs text-dim"><Spinner /> {t('Проверяем токен в FunStat…')}</span>}
          <Button type="submit" variant="primary" disabled={!ready}>{current ? t('Сохранить') : t('Добавить')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
