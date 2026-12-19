import { useState, type ReactNode } from 'react';
import { FileCheck2, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import type { WaczMetaView, WaczVerifyView } from '@ft/shared';
import { Button, CopyButton, Dialog, Segmented, Spinner, Tag, WarnNote } from '../../components/ui.tsx';
import { codeText } from '../../lib/errors.ts';
import { useWaczVerify } from './siteArchive.ts';
import { errorText } from '../../lib/errors.ts';
import { fmtBytes, fmtDate } from '../../lib/format.ts';
import { t, tc } from '../../lib/i18n.ts';
import { trpc } from '../../lib/trpc.ts';

// «Сведения об архиве» WACZ: что записано в datapackage.json в корне архива (название, программа, даты, файлы с
// sha256), подпись из datapackage-digest.json (сверяет сервер) и список страниц (pages/pages.jsonl). Всё это — данные
// из чужого файла: адреса показываются текстом, не ссылками.

export type WaczMetaTarget = { dossierId: string; itemId: string; archiveId: string };

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[11rem_1fr] gap-3 py-1 text-sm">
      <div className="text-dim">{label}</div>
      <div className="min-w-0 wrap-anywhere">{children}</div>
    </div>
  );
}

// Время из чужого файла: не разобралось — показывается как записано.
const date = (iso: string | null) => (!iso ? '—' : Number.isNaN(Date.parse(iso)) ? iso : fmtDate(iso, true));

function Signature({ digest }: { digest: WaczMetaView['digest'] }) {
  if (!digest) {
    return (
      <div className="flex items-start gap-2 text-sm text-dim">
        <ShieldQuestion size={16} className="mt-0.5 shrink-0" />
        <span>{t('Архив не подписан: в нём нет datapackage-digest.json.')}</span>
      </div>
    );
  }
  const s = digest.signed;
  const ok = digest.hashOk && s?.valid === true;
  const bad = !digest.hashOk || s?.valid === false;
  return (
    <div className="space-y-2">
      <div className={`flex items-start gap-2 text-sm ${ok ? 'text-mint' : bad ? 'text-danger' : 'text-warn'}`}>
        {ok ? <ShieldCheck size={16} className="mt-0.5 shrink-0" /> : bad ? <ShieldAlert size={16} className="mt-0.5 shrink-0" /> : <ShieldQuestion size={16} className="mt-0.5 shrink-0" />}
        <span>
          {!digest.hashOk ? t('datapackage.json не совпадает с записанным в datapackage-digest.json — описание архива изменено после подписи')
            : !s ? t('Хеш datapackage.json совпадает, но подписи нет')
            : s.valid === true ? t('Подпись верна: datapackage.json не менялся после подписи этим ключом')
            : s.valid === false ? t('Подпись не сходится — datapackage.json или подпись изменены')
            : t('Подпись есть, но её формат проверить не удалось')}
        </span>
      </div>
      {s && (
        <div className="rounded-md border border-line-soft px-3 py-1">
          {s.domain && <Row label={t('Подписано доменом')}>{s.domain} <span className="text-xs text-mute">— {t('сертификат домена не проверяется')}</span></Row>}
          <Row label={t('Подписано')}>{date(s.created)}</Row>
          {s.software && <Row label={t('Программа')}>{s.software}</Row>}
          {s.keyFingerprint && (
            <Row label={t('Отпечаток ключа')}>
              <span className="inline-flex items-center gap-1 font-mono text-[11px]">{s.keyFingerprint.slice(0, 32)}… <CopyButton value={s.keyFingerprint} /></span>
            </Row>
          )}
        </div>
      )}
      {s && !s.domain && (
        <div className="text-xs text-mute">
          {t('Ключ создаётся браузером при записи и не говорит, кто снимал архив. Подпись подтверждает, что не меняли описание архива (datapackage.json); что не меняли и сами файлы, показывает проверка sha256 ниже.')}
        </div>
      )}
    </div>
  );
}

type Verify = ReturnType<typeof useWaczVerify>;

const VERIFY_TAG: Record<WaczVerifyView['files'][number]['result'], { tone: 'mint' | 'danger' | 'dim'; text: string }> = {
  ok: { tone: 'mint', text: 'sha256 совпал' },
  bad: { tone: 'danger', text: 'sha256 не совпал' },
  missing: { tone: 'danger', text: 'нет в архиве' },
  skipped: { tone: 'dim', text: 'sha256 не записан' },
};

function Details({ m, verify }: { m: WaczMetaView; verify: Verify }) {
  const checked = verify.view?.state === 'done' ? new Map(verify.view.files.map((f) => [f.path, f.result])) : null;
  return (
    <div className="space-y-5">
      <div>
        {m.title && <Row label={t('Название')}>{m.title}</Row>}
        {m.description && <Row label={t('Описание')}><span className="whitespace-pre-wrap">{m.description}</span></Row>}
        {m.mainPageUrl && <Row label={t('Главная страница')}><span className="font-mono text-xs">{m.mainPageUrl}</span></Row>}
        {m.mainPageDate && <Row label={t('Снята')}>{date(m.mainPageDate)}</Row>}
        <Row label={t('Создан')}>{date(m.created)}</Row>
        {m.modified && <Row label={t('Изменён')}>{date(m.modified)}</Row>}
        {m.software && <Row label={t('Программа')}>{m.software}</Row>}
        {m.waczVersion && <Row label={t('Версия WACZ')}>{m.waczVersion}</Row>}
        <Row label={t('Размер')}>{t('{size}, элементов в архиве: {n}', { size: fmtBytes(m.size), n: m.entries })}</Row>
        {m.extra.map((e) => <Row key={e.key} label={e.key}>{e.value}</Row>)}
      </div>
      <div>
        <div className="label-mono mb-2">{tc('wacz', 'Подпись')}</div>
        <Signature digest={m.digest} />
      </div>
      {m.resources.length > 0 && (
        <div>
          <div className="label-mono mb-2">{t('Файлы архива')}</div>
          <div className="space-y-1.5">
            {m.resources.map((r, i) => (
              // Пути — из чужого файла и могут повторяться: ключ — место в списке.
              <div key={i} className="rounded-md border border-line-soft px-3 py-1.5">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-mono text-xs">{r.path}</span>
                  {r.bytes !== null && <span className="font-mono text-[11px] text-mute">{fmtBytes(r.bytes)}</span>}
                  <span className="flex-1" />
                  {r.check === 'ok' ? <Tag tone="mint">{t('есть')}</Tag>
                    : r.check === 'missing' ? <Tag tone="danger">{t('нет в архиве')}</Tag>
                    : <Tag tone="danger">{t('другой размер')}</Tag>}
                  {r.check !== 'missing' && checked?.has(r.path) && (
                    <Tag tone={VERIFY_TAG[checked.get(r.path)!].tone}>{t(VERIFY_TAG[checked.get(r.path)!].text)}</Tag>
                  )}
                </div>
                {r.hash && (
                  <div className="mt-0.5 flex items-center gap-1 font-mono text-[10px] text-mute">
                    <span className="truncate">{r.hash}</span>
                    <CopyButton value={r.hash} />
                  </div>
                )}
              </div>
            ))}
          </div>
          <VerifyPanel m={m} verify={verify} />
        </div>
      )}
    </div>
  );
}

function Pages({ pages }: { pages: WaczMetaView['pages'] }) {
  if (!pages) return <div className="text-sm text-dim">{t('Списка страниц в архиве нет.')}</div>;
  return (
    <div className="space-y-1.5">
      {pages.list.map((p, i) => (
        <div key={i} className="rounded-md border border-line-soft px-3 py-1.5">
          {p.title && <div className="text-sm wrap-anywhere">{p.title}</div>}
          <div className="font-mono text-[11px] text-dim wrap-anywhere">{p.url}</div>
          {p.ts && <div className="font-mono text-[10px] text-mute">{date(p.ts)}</div>}
        </div>
      ))}
      {pages.total > pages.list.length && <div className="text-xs text-mute">{t('Показаны первые {n} страниц из {total}', { n: pages.list.length, total: pages.total })}</div>}
    </div>
  );
}

function Raw({ m }: { m: WaczMetaView }) {
  const block = (name: string, text: string) => (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <span className="font-mono text-xs text-dim">{name}</span>
        <CopyButton value={text} />
      </div>
      <pre className="max-h-[50vh] overflow-auto rounded-md border border-line-soft bg-bg-soft p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</pre>
    </div>
  );
  return (
    <div className="space-y-4">
      {block('datapackage.json', m.raw.datapackage)}
      {m.raw.digest !== null && block('datapackage-digest.json', m.raw.digest)}
    </div>
  );
}

/** Проверка sha256 файлов: кнопка, ход, итог. */
function VerifyPanel({ m, verify }: { m: WaczMetaView; verify: Verify }) {
  const v = verify.view;
  if (v?.state === 'running') {
    const pct = v.total ? Math.min(100, Math.round((v.bytes / v.total) * 100)) : null;
    return (
      <div className="mt-2 space-y-1.5 rounded-md border border-line-soft px-3 py-2">
        <div className="flex items-center gap-2 text-sm text-dim"><Spinner /> {t('Проверка sha256 файлов…')}</div>
        <div className="h-2 overflow-hidden rounded-full border border-line bg-mint/5" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
          <div className={`h-full rounded-full bg-mint transition-[width] duration-300 ${pct === null ? 'progress-indeterminate' : ''}`} style={pct === null ? undefined : { width: `${pct}%` }} />
        </div>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] text-mute">{v.total ? `${fmtBytes(v.bytes)} / ${fmtBytes(v.total)}` : fmtBytes(v.bytes)}</span>
          <span className="flex-1" />
          <Button type="button" size="sm" onClick={verify.cancel}>{t('Отмена')}</Button>
        </div>
      </div>
    );
  }
  if (v?.state === 'done') {
    const bad = v.files.filter((f) => f.result === 'bad' || f.result === 'missing').length;
    const skipped = v.files.filter((f) => f.result === 'skipped').length;
    const signed = m.digest?.hashOk && m.digest.signed?.valid === true;
    return (
      <div className={`mt-2 flex items-start gap-2 text-sm ${bad ? 'text-danger' : skipped ? 'text-warn' : 'text-mint'}`}>
        {bad ? <ShieldAlert size={16} className="mt-0.5 shrink-0" /> : <FileCheck2 size={16} className="mt-0.5 shrink-0" />}
        <span>
          {bad ? t('Файлов с несовпавшим sha256 или отсутствующих: {n} — архив изменён после записи', { n: bad })
            : skipped ? t('sha256 проверенных файлов совпадают; файлов без записанного sha256: {n} — их содержимое не проверить', { n: skipped })
            : signed ? t('Архив цел: подпись верна, sha256 всех файлов совпадают с подписанным datapackage.json')
            : t('sha256 всех файлов совпадают с datapackage.json')}
        </span>
      </div>
    );
  }
  return (
    <div className="mt-2 space-y-1.5">
      {v?.state === 'failed' && v.error !== 'ARCHIVE_CANCELLED' && <WarnNote>{codeText(v.error ?? 'WACZ_VERIFY_FAILED')}</WarnNote>}
      {verify.error && <WarnNote>{errorText(verify.error)}</WarnNote>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" onClick={() => { verify.reset(); verify.start(); }} disabled={verify.starting}>
          <FileCheck2 size={13} /> {t('Проверить sha256 файлов')}
        </Button>
        <span className="text-xs text-mute">{t('архив будет прочитан целиком — {size}', { size: fmtBytes(m.size) })}</span>
      </div>
      <div className="text-xs text-mute">{t('Без этой проверки сверяются только наличие и размер файлов.')}</div>
    </div>
  );
}

/** Окно сведений WACZ сохранённого архива ссылки; target = null — закрыто. */
export function WaczMetaDialog({ target, onClose }: { target: WaczMetaTarget | null; onClose: () => void }) {
  const [tab, setTab] = useState<'details' | 'pages' | 'raw'>('details');
  const q = trpc.siteArchive.waczMeta.useQuery(target ?? { dossierId: '', itemId: '', archiveId: '' }, {
    enabled: !!target, staleTime: Infinity, retry: false,
  });
  const m = q.data;
  const verify = useWaczVerify(target);
  const close = () => {
    verify.cancel();
    verify.reset();
    setTab('details');
    onClose();
  };
  return (
    <Dialog open={!!target} onOpenChange={(v) => !v && close()} title={t('Сведения об архиве WACZ')} wide>
      {q.isLoading && <div className="flex items-center gap-2 text-sm text-dim"><Spinner /> {t('Чтение архива…')}</div>}
      {q.error && <WarnNote>{errorText(q.error)}</WarnNote>}
      {m && (
        // Высота не прыгает при смене вкладок: окно центрировано, и короткая вкладка уводила бы кнопки из-под курсора.
        <div className="min-h-[60vh] space-y-4">
          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              { value: 'details', label: t('Сведения') },
              { value: 'pages', label: m.pages ? t('Страницы ({n})', { n: m.pages.total }) : t('Страницы') },
              { value: 'raw', label: t('Как в файле') },
            ]}
          />
          {tab === 'details' ? <Details m={m} verify={verify} /> : tab === 'pages' ? <Pages pages={m.pages} /> : <Raw m={m} />}
        </div>
      )}
    </Dialog>
  );
}
