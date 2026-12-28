import { useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import clsx from 'clsx';
import { Camera, ExternalLink, Globe, Link2, NotebookPen, User, Users, Waypoints } from 'lucide-react';
import { attrCopyValue, attrDisplayValue, glyphOf, type DossierItem } from '@ft/shared';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';
import { MarkdownView } from '../../components/Markdown.tsx';
import { SourceBadge } from '../../components/SourceBadge.tsx';
import { TagChip } from '../../components/Tags.tsx';
import { Card, CopyButton, Dialog, Tag } from '../../components/ui.tsx';
import { fmtDate } from '../../lib/format.ts';
import { t } from '../../lib/i18n.ts';
import { shotDate } from '../../lib/shotImage.ts';
import type { RouterOutputs } from '../../lib/trpc.ts';
import { groupAttributes, orderAttributes, parentOf } from '../dossiers/attrOrder.ts';
import { attrLabelOf, platformLabel } from '../dossiers/labels.ts';
import { MediaGallery } from '../dossiers/MediaGallery.tsx';
import { PostsCard } from '../dossiers/PostsCard.tsx';

// Публичная страница досье: те же разделы, что на обычной, только для чтения. Пустые разделы не показываются.

type Page = Extract<RouterOutputs['publicLink']['get'], { kind: 'dossier' }>;
type Of<T extends DossierItem['type']> = Extract<DossierItem, { type: T }>;
type Other = Page['members'][number];

const nothing = () => {};
const noOrder = async () => false;

export function PublicDossier({ page, actions }: { page: Page; actions: ReactNode }) {
  const d = page.dossier;
  const items = <T extends DossierItem['type']>(type: T) => d.items.filter((i): i is Of<T> => i.type === type);
  const attrs = items('attribute');
  // Пиктограмма вместо фото — обложка, а не снимок: в галерее ей не место.
  const media = items('media').filter((m) => !glyphOf(m.url));
  const social = items('link').filter((l) => l.kind !== 'web');
  const web = items('link').filter((l) => l.kind === 'web');
  const notes = items('note');
  const posts = items('post');
  const Icon = d.kind === 'group' ? Users : User;

  return (
    <div className="text-plus-1 grid gap-[1.2rem] pb-[1.2rem] pl-6 pr-[30px] pt-2.5 lg:grid-cols-[minmax(0,1fr)_400px]">
      <div className="min-w-0 space-y-[1.2rem]">
        <header className="flex flex-wrap items-start gap-[1.2rem]">
          <span className="grid size-32 shrink-0 place-items-center overflow-hidden rounded-2xl border border-line bg-bg-soft text-mint/30 shadow-glow-sm">
            {d.coverMediaUrl ? <img src={d.coverMediaUrl} alt="" className="size-full object-cover" /> : <Icon size={48} />}
          </span>
          <div className="min-w-0 flex-1 space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <Tag tone="dim">{d.kind === 'group' ? t('группа лиц') : t('персона')}</Tag>
                <span className="font-mono text-[11px] text-mute">{t('изменено {date}', { date: fmtDate(d.updatedAt, true) })}</span>
              </div>
              {actions}
            </div>
            <h1 className="break-words text-3xl font-extrabold tracking-tight">{d.title}</h1>
            {d.tags.length > 0 && <div className="flex flex-wrap gap-1.5">{d.tags.map((tag) => <TagChip key={tag.id} tag={tag} />)}</div>}
          </div>
        </header>

        {d.summaryMd.trim() && <Card compact title={t('Сводка')}><MarkdownView source={d.summaryMd} /></Card>}

        {page.members.length > 0 && (
          <Card compact title={t('Участники группы')}>
            <div className="flex flex-wrap gap-2">{page.members.map((m) => <OtherLink key={m.token} other={m} />)}</div>
          </Card>
        )}

        {media.length > 0 && (
          <Card compact title={<><Camera size={13} /> {t('Медиа (изображения, видео, PDF)')}</>}>
            <MediaGallery items={media} editable={false} coverUrl={d.coverMediaUrl} onReorder={noOrder} onRemove={nothing} onCover={nothing} onEdit={nothing} />
          </Card>
        )}

        {web.length > 0 && <WebLinks links={web} />}
        {posts.length > 0 && <PostsCard posts={posts} editable={false} onAdd={nothing} onRemove={nothing} />}

        {notes.length > 0 && (
          <Card compact title={<><NotebookPen size={13} /> {t('Заметки')}</>}>
            <div className="space-y-[0.8rem]">
              {notes.map((n) => (
                <article key={n.id} className="rounded-xl border border-line-soft p-[0.8rem]">
                  <div className="mb-2 flex items-center justify-between gap-2 font-mono text-[11px] text-mute">
                    {fmtDate(n.createdAt, true)} <SourceBadge source={n.source} />
                  </div>
                  <MarkdownView source={n.markdown} />
                </article>
              ))}
            </div>
          </Card>
        )}
      </div>

      <div className="min-w-0 space-y-[1.2rem]">
        {attrs.length > 0 && <Attributes attrs={attrs} />}

        {page.relations.length > 0 && (
          <Card compact title={<><Waypoints size={13} /> {t('Связи')}</>}>
            <div className="space-y-2">
              {page.relations.map((r) => (
                <div key={r.id} className="flex flex-wrap items-center gap-2">
                  <OtherLink other={r.other} />
                  <span className="rounded-md border border-line bg-mint/5 px-2 py-0.5 font-mono text-[11px] leading-5">
                    <span className="text-mint">{r.predefined ? t(r.typeText) : r.typeText}</span>
                    {r.note && <span className="text-dim"> · {r.note}</span>}
                  </span>
                </div>
              ))}
            </div>
          </Card>
        )}

        {social.length > 0 && (
          <Card compact title={<><Link2 size={13} /> {t('Соцсети')}</>}>
            <div className="space-y-1.5">
              {social.map((l) => (
                <div key={l.id} className="flex items-center gap-2.5 rounded-lg border border-line-soft px-3 py-2">
                  <Tag tone="dim" className="w-20 justify-center">{platformLabel(l.platform)}</Tag>
                  <LinkLine link={l} />
                </div>
              ))}
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}

/** Другое публичное досье того же владельца. */
function OtherLink({ other }: { other: Other }) {
  return (
    <Link to="/p/$token" params={{ token: other.token }} className="inline-flex min-w-0 items-center gap-2 rounded-lg border border-line-soft px-2 py-1 text-sm font-semibold hover:border-line hover:text-mint">
      <span className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-full border border-line bg-bg-soft text-mint/40">
        {other.coverMediaUrl ? <img src={other.coverMediaUrl} alt="" className="size-full object-cover" /> : <User size={14} />}
      </span>
      <span className="truncate">{other.title}</span>
    </Link>
  );
}

function LinkLine({ link: l }: { link: Of<'link'> }) {
  return (
    <a href={l.url} target="_blank" rel="noreferrer noopener" className="flex min-w-0 flex-1 items-center gap-2 hover:text-mint">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{l.title || l.url}</span>
        {l.title && <span className="block truncate font-mono text-[10px] text-mute">{l.url}</span>}
      </span>
      <ExternalLink size={12} className="shrink-0 text-mute" />
    </a>
  );
}

function Attributes({ attrs }: { attrs: Of<'attribute'>[] }) {
  const byId = new Map(attrs.map((a) => [a.id, a]));
  const ids = groupAttributes(orderAttributes(attrs).map((a) => a.id), byId);
  return (
    <Card compact title={t('Атрибуты')}>
      <div className="divide-y divide-line-soft">
        {ids.map((id) => {
          const a = byId.get(id)!;
          const child = !!parentOf(a, byId);
          return (
            <div key={id} className={clsx('grid grid-cols-[7rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 py-2', child && 'pl-[1.125rem]')}>
              <span className="flex items-center gap-1 pt-0.5 font-mono text-[10px] uppercase tracking-wider text-mute">
                {child && <Link2 size={12} className="-ml-[1.125rem] text-mint/70" />}
                <AttrGlyph field={a.key} size={12} className="text-mint/70" />
                <span className="truncate">{attrLabelOf(a)}</span>
              </span>
              <div className="whitespace-pre-line break-words font-mono text-sm">{attrDisplayValue(a.key, a.value)}</div>
              <SourceBadge source={a.source} className="justify-self-start" />
              <span className="flex items-center gap-2">
                <CopyButton value={attrCopyValue(a.key, a.value)} title={t('Скопировать: {name}', { name: attrLabelOf(a) })} />
                {a.color && <span className="ml-auto size-3 rounded-sm" style={{ background: a.color }} />}
              </span>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

type Shot = NonNullable<Of<'link'>['shots']>[number];

/** «Ссылки» — внешние сайты со снимками страниц (архивы страниц на публичную страницу не попадают). */
function WebLinks({ links }: { links: Of<'link'>[] }) {
  const [viewing, setViewing] = useState<Shot | null>(null);
  return (
    <Card compact title={<><Globe size={13} /> {t('Ссылки')}</>}>
      <div className="space-y-1.5">
        {links.map((l) => (
          <div key={l.id} className="rounded-lg border border-line-soft px-3 py-2">
            <LinkLine link={l} />
            {!!l.shots?.length && (
              <div className="mt-2 flex flex-wrap gap-2">
                {l.shots.map((s, i) => (
                  <figure key={i}>
                    <button type="button" onClick={() => setViewing(s)} title={t('Открыть снимок')} className="block cursor-pointer overflow-hidden rounded-md border border-line-soft transition hover:border-line">
                      <img src={s.url} alt="" className="h-24 w-40 object-cover object-top" />
                    </button>
                    <figcaption className="mt-0.5 font-mono text-[10px] text-mute">{t('по состоянию на {date}', { date: shotDate(s.at) })}</figcaption>
                  </figure>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
      <Dialog open={!!viewing} onOpenChange={(v) => !v && setViewing(null)} title={viewing ? t('по состоянию на {date}', { date: shotDate(viewing.at) }) : ''} wide>
        {viewing && <img src={viewing.url} alt="" className="max-h-[70vh] w-full rounded-lg border border-line object-contain" />}
      </Dialog>
    </Card>
  );
}
