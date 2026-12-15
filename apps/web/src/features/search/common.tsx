import { useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { FolderPlus, History, Save, Trash2, type LucideIcon } from 'lucide-react';
import type { SearchSection, Step2Info } from '@ft/shared';
import { Button, Card, Empty, Spinner } from '../../components/ui.tsx';
import { trpc, type RouterOutputs } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { ago } from '../../lib/format.ts';
import { toast } from '../../lib/toast.ts';
import { t, tx } from '../../lib/i18n.ts';
import { kindLabel } from './job.ts';
import { AttrGlyph } from '../../components/AttrGlyph.tsx';

// Общее для разделов поиска: раскладка «поиск + история», состояние задачи, панель действий (хуки — в job.ts).

export function SearchLayout({
  section, title, titleExtra, subtitle, activeId, onOpen, history, full, children,
}: {
  /** Раздел истории поиска (search.recent); разделы со своей историей передают history. */
  section?: SearchSection;
  title: string;
  /** Что показать в строке заголовка после названия (мелкая подпись, ссылки). */
  titleExtra?: ReactNode;
  subtitle: string;
  activeId?: string | null;
  onOpen?: (id: string) => void;
  /** Свой блок истории вместо стандартного. */
  history?: ReactNode;
  /**
   * Результат во весь экран (сохранённые данные в режиме редактирования): заголовок и история скрыты, но не
   * размонтированы; форму поиска страница прячет сама.
   */
  full?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={clsx('grid gap-6 pt-2.5 pb-6 pl-6 pr-[30px]', !full && 'xl:grid-cols-[minmax(0,1fr)_300px]')}>
      <div className="min-w-0 space-y-6">
        <header className={clsx('animate-fade-up', full && 'hidden')}>
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <h1 className="text-2xl font-extrabold">{title}</h1>
            {titleExtra}
          </div>
          <p className="mt-1 text-sm text-dim">{subtitle}</p>
        </header>
        {children}
      </div>
      <aside className={clsx('space-y-4', full && 'hidden')}>
        {history ?? (section && onOpen ? <HistoryCard section={section} activeId={activeId ?? null} onOpen={onOpen} /> : null)}
      </aside>
    </div>
  );
}

/**
 * Виды поиска вкладками под заголовком — в стиле вкладок «Поиска по атрибутам». compact — меньше отступы, чтобы
 * много вкладок помещалось в одну строку.
 */
export function ModeTabs<Id extends string>({ modes, icons, value, onChange, compact }: {
  modes: readonly { id: Id; label: string }[];
  icons: Record<Id, LucideIcon>;
  value: Id;
  onChange: (id: Id) => void;
  compact?: boolean;
}) {
  return (
    <nav className={clsx('-mt-2 flex flex-wrap border-b border-line', !compact && 'gap-1')}>
      {modes.map(({ id, label }) => {
        const Icon: LucideIcon = icons[id];
        return (
          <button
            key={id}
            type="button"
            onClick={() => onChange(id)}
            className={clsx(
              '-mb-px flex cursor-pointer items-center border-b-2 py-2.5 text-sm font-semibold transition',
              compact ? 'gap-1.5 px-2.5' : 'gap-2 px-4',
              value === id ? 'border-mint text-mint' : 'border-transparent text-dim hover:text-text',
            )}
          >
            <Icon size={15} /> {t(label)}
          </button>
        );
      })}
    </nav>
  );
}

function HistoryCard({ section, activeId, onOpen }: { section: SearchSection; activeId: string | null; onOpen: (id: string) => void }) {
  const utils = trpc.useUtils();
  const recent = trpc.search.recent.useQuery({ section });
  const [confirming, setConfirming] = useState(false);
  const clear = trpc.search.clearHistory.useMutation({
    onSuccess: (n) => {
      void utils.search.recent.invalidate({ section });
      toast(t('История очищена: {n}', { n }));
      setConfirming(false);
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const items = recent.data ?? [];

  return (
    <Card title={<><History size={13} /> {t('История')}</>}>
      {!items.length && <div className="font-mono text-xs text-mute">{t('Пока пусто')}</div>}
      <div className="max-h-[60vh] space-y-1 overflow-auto">
        {items.map((s) => (
          <button
            key={s.id}
            onClick={() => onOpen(s.id)}
            className={clsx('block w-full cursor-pointer rounded-lg px-2.5 py-2 text-left transition hover:bg-mint/5', s.id === activeId && 'bg-mint/10')}
          >
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-sm">{s.query}</span>
              {/* К строке прикреплены сохранённые для редактирования данные: по щелчку откроются они. */}
              {s.saved && (
                <span className="shrink-0 text-warn" title={t('Сохранённые данные — откроются для редактирования')}>
                  <Save size={14} />
                </span>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-mute">
              <span className="flex min-w-0 items-center gap-1">
                {section === 'attr' && <AttrGlyph kind={s.kind} size={11} className="text-mint/70" />}
                <span className="truncate">{kindLabel(section, s.kind)}</span>
              </span>
              {s.deep && <span className="text-mint">deep</span>}
              {s.params.step2 && <span className="text-mint">{t('шаг²')}</span>}
              {s.state === 'failed' && <span className="text-danger">{t('ошибка')}</span>}
              <span className="shrink-0">· {ago(s.startedAt)}</span>
              {s.state === 'running' && <Spinner className="size-2.5" />}
            </div>
          </button>
        ))}
      </div>
      {items.length > 0 && (
        <div className="mt-3 border-t border-line-soft pt-3">
          {confirming ? (
            <div className="flex items-center gap-2">
              <span className="flex-1 font-mono text-[11px] text-dim">{t('Удалить {n} запр.?', { n: items.length })}</span>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>{t('Нет')}</Button>
              <Button size="sm" variant="danger" onClick={() => clear.mutate({ section })} disabled={clear.isPending}>{t('Да')}</Button>
            </div>
          ) : (
            <Button size="sm" variant="ghost" className="w-full" onClick={() => setConfirming(true)}>
              <Trash2 size={13} /> {t('Очистить историю')}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

/** Состояния «выполняется / ошибка». error — ошибка запроса задачи (сервер её не нашёл). Возвращает null, когда пора рисовать результат. */
export function JobStatus({ job, loading, error }: { job: RouterOutputs['search']['job'] | undefined; loading: boolean; error?: string | null }) {
  if (error) return <Card><div className="text-danger">{error}</div></Card>;
  if (loading || !job) return <Empty><Spinner /></Empty>;
  const step2 = (job.result as { step2?: Step2Info } | null)?.step2;
  if (job.state === 'running' && step2) {
    const done = step2.queries.filter((q) => q.state !== 'pending').length;
    return (
      <Card>
        <div className="flex items-center gap-3 font-mono text-sm text-mint">
          <Spinner /> {t('Второй шаг: поиск по найденным атрибутам — {done} из {total}', { done, total: step2.queries.length })}
        </div>
        <div className="mt-3 h-1 overflow-hidden rounded bg-line-soft">
          <div className="h-full bg-mint transition-all" style={{ width: `${(done / Math.max(1, step2.queries.length)) * 100}%` }} />
        </div>
      </Card>
    );
  }
  if (job.state === 'running') {
    return (
      <Card>
        <div className="flex items-center gap-3 font-mono text-sm text-mint">
          <Spinner /> {t('Запрос выполняется в базе… шлюз вернул задачу, опрашиваю результат')}
        </div>
      </Card>
    );
  }
  if (job.state === 'failed') return <Card><div className="text-danger">{tx(job.error ?? '')}</div></Card>;
  return null;
}

export function ResultBar({
  summary, note, selected, onAdd, label, lead, extra,
}: {
  summary: string;
  /** Строка под итогом (данные FunStat в поиске по Telegram). */
  note?: ReactNode;
  selected: number;
  onAdd: () => void;
  label?: string;
  /** Кнопки слева от «Снимок в досье» (экспорт в PDF и Excel в поиске по атрибутам, отслеживание в поиске по Telegram). */
  lead?: ReactNode;
  /** Кнопки справа от «Снимок в досье» (PDF в поиске по Telegram). */
  extra?: ReactNode;
}) {
  return (
    <div className="sticky top-0 z-10 flex items-center justify-between gap-3 rounded-xl border border-line bg-panel/95 px-4 py-2.5 backdrop-blur">
      <div className="font-mono text-xs text-dim">
        <span className="text-mint">{summary}</span> · {t('отмечено: {n}', { n: selected })}
        {note}
      </div>
      <div className="flex items-center gap-2">
        {lead}
        <Button variant="primary" size="sm" onClick={onAdd}>
          <FolderPlus size={15} /> {label ?? (selected ? t('Отмеченное в досье') : t('Снимок в досье'))}
        </Button>
        {extra}
      </div>
    </div>
  );
}
