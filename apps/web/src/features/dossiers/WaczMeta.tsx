import { useState, type ReactNode } from 'react';
import { ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import type { WaczMetaView } from '@ft/shared';
import { CopyButton, Dialog, Segmented, Spinner, Tag, WarnNote } from '../../components/ui.tsx';
import { errorText } from '../../lib/errors.ts';
import { fmtBytes, fmtDate } from '../../lib/format.ts';
import { t } from '../../lib/i18n.ts';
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

const date = (iso: string | null) => (iso ? fmtDate(iso, true) : '—');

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
          {t('Ключ создаётся браузером при записи и не говорит, кто снимал архив. Подпись подтверждает, что описание архива (а через sha256 в нём — и его файлы) не меняли после записи.')}
        </div>
      )}
    </div>
  );
}

function Details({ m }: { m: WaczMetaView }) {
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
        <div className="label-mono mb-2">{t('Подпись')}</div>
        <Signature digest={m.digest} />
      </div>
      {m.resources.length > 0 && (
        <div>
          <div className="label-mono mb-2">{t('Файлы архива')}</div>
          <div className="space-y-1.5">
            {m.resources.map((r) => (
              <div key={r.path} className="rounded-md border border-line-soft px-3 py-1.5">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-mono text-xs">{r.path}</span>
                  {r.bytes !== null && <span className="font-mono text-[11px] text-mute">{fmtBytes(r.bytes)}</span>}
                  <span className="flex-1" />
                  {r.check === 'ok' ? <Tag tone="mint">{t('есть')}</Tag>
                    : r.check === 'missing' ? <Tag tone="danger">{t('нет в архиве')}</Tag>
                    : <Tag tone="danger">{t('другой размер')}</Tag>}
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
          <div className="mt-1.5 text-xs text-mute">{t('Сверяются наличие и размер файлов; sha256 содержимого не пересчитывается.')}</div>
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

/** Окно сведений WACZ сохранённого архива ссылки; target = null — закрыто. */
export function WaczMetaDialog({ target, onClose }: { target: WaczMetaTarget | null; onClose: () => void }) {
  const [tab, setTab] = useState<'details' | 'pages' | 'raw'>('details');
  const q = trpc.siteArchive.waczMeta.useQuery(target ?? { dossierId: '', itemId: '', archiveId: '' }, {
    enabled: !!target, staleTime: Infinity, retry: false,
  });
  const m = q.data;
  return (
    <Dialog open={!!target} onOpenChange={(v) => !v && onClose()} title={t('Сведения об архиве WACZ')} wide>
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
          {tab === 'details' ? <Details m={m} /> : tab === 'pages' ? <Pages pages={m.pages} /> : <Raw m={m} />}
        </div>
      )}
    </Dialog>
  );
}
