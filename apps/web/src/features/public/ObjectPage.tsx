import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import clsx from 'clsx';
import { FileText, Lightbulb, ListChecks, Network } from 'lucide-react';
import { listPdfRows, type Tag as ObjectTag } from '@ft/shared';
import { MarkdownView } from '../../components/Markdown.tsx';
import { TagChip } from '../../components/Tags.tsx';
import { Button, Spinner, Tag } from '../../components/ui.tsx';
import { fmtDate } from '../../lib/format.ts';
import { t } from '../../lib/i18n.ts';
import type { RouterOutputs } from '../../lib/trpc.ts';
import { FactsPanel } from '../investigations/FactsPanel.tsx';
import { HypothesesPanel } from '../investigations/HypothesesPanel.tsx';
import { DataTab } from '../lists/DataTab.tsx';
import { PublicDossier } from './PublicDossier.tsx';

// Досье, расследование или список для читателя без учётной записи: публичная страница (PublicPage) и страница гостя
// (GuestPage). Только просмотр и PDF. Сервер уже убрал всё, что наружу не показывается (server public/view.ts).

type Page = RouterOutputs['publicLink']['get'];

const GraphEditor = lazy(() => import('../investigations/GraphEditor.tsx').then((m) => ({ default: m.GraphEditor })));

/** Кнопка «PDF»: отчёт у публичной страницы и у страницы гостя просят разные процедуры. */
export interface PdfExport { run: () => void; busy: boolean }

export function ObjectPage({ page, pdf }: { page: Page; pdf: PdfExport }) {
  const title = page.kind === 'dossier' ? page.dossier.title : page.kind === 'investigation' ? page.investigation.title : page.list.title;
  useEffect(() => {
    const before = document.title;
    document.title = title;
    return () => void (document.title = before);
  }, [title]);
  if (page.kind === 'dossier') return <PublicDossier page={page} actions={<PdfButton pdf={pdf} />} />;
  if (page.kind === 'investigation') return <PublicInvestigation page={page} pdf={pdf} />;
  return <PublicList page={page} pdf={pdf} />;
}

function PdfButton({ pdf, note }: { pdf: PdfExport; note?: string }) {
  return (
    <Button size="sm" onClick={pdf.run} disabled={pdf.busy} title={note ?? t('Экспорт в PDF')}>
      {pdf.busy ? <Spinner className="size-3.5" /> : <FileText size={14} />} PDF
    </Button>
  );
}

/** Шапка расследования и списка: вид, дата, название, теги, описание. */
function Header({ kind, title, updatedAt, tags, descriptionMd, actions, children }: {
  kind: string; title: string; updatedAt: string; tags: ObjectTag[]; descriptionMd: string; actions: ReactNode; children?: ReactNode;
}) {
  return (
    <header className={clsx('border-b border-line bg-panel/60 pl-6 pr-[30px] pt-2.5 backdrop-blur', !children && 'pb-3')}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Tag tone="dim">{kind}</Tag>
            <span className="font-mono text-[11px] text-mute">{t('изменено {date}', { date: fmtDate(updatedAt, true) })}</span>
          </div>
          <h1 className="break-words text-2xl font-extrabold tracking-tight">{title}</h1>
          {tags.length > 0 && <div className="flex flex-wrap gap-1.5">{tags.map((tag) => <TagChip key={tag.id} tag={tag} />)}</div>}
        </div>
        {actions}
      </div>
      {descriptionMd.trim() && <div className="mt-3 max-h-[30vh] overflow-auto rounded-xl border border-line-soft p-[0.8rem]"><MarkdownView source={descriptionMd} /></div>}
      {children}
    </header>
  );
}

const TABS = [
  { id: 'graph', label: 'Связи', icon: Network },
  { id: 'facts', label: 'Факты', icon: ListChecks },
  { id: 'hypotheses', label: 'Гипотезы', icon: Lightbulb },
] as const;

function PublicInvestigation({ page, pdf }: { page: Extract<Page, { kind: 'investigation' }>; pdf: PdfExport }) {
  const inv = page.investigation;
  const { tab = 'graph', focus, full: fullParam } = useSearch({ strict: false });
  const full = !!fullParam && tab === 'graph';
  const navigate = useNavigate();
  const count = { graph: inv.nodes.length, facts: inv.facts.length, hypotheses: inv.hypotheses.length };
  return (
    <div className="text-plus-1 flex h-full flex-col">
      {/* hidden, а не удаление: граф остаётся на своём месте в дереве и не теряет состояние. */}
      <div className={clsx(full && 'hidden')}>
        <Header kind={t('расследование')} title={inv.title} updatedAt={inv.updatedAt} tags={inv.tags} descriptionMd={inv.descriptionMd} actions={<PdfButton pdf={pdf} />}>
          <nav className="mt-3 flex gap-1">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                onClick={() => void navigate({ to: '.', search: { tab: id } })}
                className={clsx(
                  'flex cursor-pointer items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-semibold transition',
                  tab === id ? 'border-mint text-mint' : 'border-transparent text-dim hover:text-text',
                )}
              >
                <Icon size={15} /> {t(label)}
                <span className="font-mono text-[10px] text-mute">{count[id]}</span>
              </button>
            ))}
          </nav>
        </Header>
      </div>
      <div className="min-h-0 flex-1">
        {tab === 'graph' && (
          <Suspense fallback={<div className="grid h-full place-items-center"><Spinner /></div>}>
            <GraphEditor investigationId={inv.id} version={inv.version} nodes={inv.nodes} edges={inv.edges} facts={inv.facts} editable={false} focus={focus}
              fullscreen={full}
              onFullscreen={(v) => void navigate({ to: '.', search: (prev) => ({ ...prev, full: v || undefined }), replace: !v })}
              publicDossiers={page.dossiers}
            />
          </Suspense>
        )}
        {tab === 'facts' && <FactsPanel inv={inv} editable={false} readerPage />}
        {tab === 'hypotheses' && <HypothesesPanel inv={inv} editable={false} />}
      </div>
    </div>
  );
}

const NO_PLACE = {};

function PublicList({ page: { list }, pdf }: { page: Extract<Page, { kind: 'list' }>; pdf: PdfExport }) {
  const rows = listPdfRows(list.columns.length);
  return (
    <div className="text-plus-1 flex h-full flex-col">
      <Header
        kind={t('список')} title={list.title} updatedAt={list.updatedAt} tags={list.tags} descriptionMd={list.descriptionMd}
        actions={<PdfButton pdf={pdf} note={list.rows.length > rows ? t('Экспорт в PDF: первые {n} строк', { n: rows }) : undefined} />}
      />
      <div className="min-h-0 flex-1"><DataTab list={list} editable={false} place={NO_PLACE} /></div>
    </div>
  );
}
