import { useState } from 'react';
import clsx from 'clsx';
import { FolderOpen, Save } from 'lucide-react';
import { LIST_SEARCH_PRESETS_MAX, listPresetParams, newId, type DataListSummary, type ListSearchPreset, type ListSearchRequest } from '@ft/shared';
import { Button, ConfirmDeleteBtn, Dialog, Field, Input, WarnNote } from '../../components/ui.tsx';
import { locale, t } from '../../lib/i18n.ts';
import { useUserSettings } from '../../lib/settings.ts';
import { toast } from '../../lib/toast.ts';

// Сохранённые параметры «Поиска списком»: личные наборы в настройках пользователя (settings.listSearchPresets).
// Набор — запрос на поиск целиком: оба списка, варианты поиска, отбор строк, колонки, соответствия и фильтр.

const iconButton = clsx(
  'grid size-9 cursor-pointer place-items-center rounded-lg border border-line text-dim transition',
  'hover:border-mint/60 hover:text-mint disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-line disabled:hover:text-dim',
);

/** Названия без учёта регистра и крайних пробелов — одно название. */
const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Кнопки «сохранить параметры» и «загрузить параметры» в строке вкладок поиска. request — настроенные параметры;
 * null — настроено не всё, сохранять нечего (кнопка недоступна, как и «Искать по списку»).
 */
export function ListPresetButtons({ request, lists, onLoad }: {
  request: ListSearchRequest | null;
  lists: readonly DataListSummary[];
  onLoad: (params: ListSearchRequest) => void;
}) {
  const { settings, update } = useUserSettings();
  const presets = settings.listSearchPresets;
  const [dialog, setDialog] = useState<'save' | 'load' | null>(null);
  const [title, setTitle] = useState('');
  const listTitle = (id: string) => lists.find((l) => l.id === id)?.title ?? t('список недоступен');

  const same = presets.find((p) => sameTitle(p.title, title));
  const full = presets.length >= LIST_SEARCH_PRESETS_MAX && !same;
  const save = () => {
    const name = title.trim();
    if (!request || !name || full) return;
    const saved: ListSearchPreset = { id: same?.id ?? newId(), title: name, savedAt: new Date().toISOString(), params: { ...request } };
    update(
      { listSearchPresets: [saved, ...presets.filter((p) => p.id !== saved.id)] },
      { onSuccess: () => toast(t('Параметры поиска сохранены: «{title}»', { title: name })) },
    );
    setDialog(null);
  };

  return (
    <>
      <button
        type="button"
        className={iconButton}
        disabled={!request}
        title={request ? t('Сохранить параметры поиска') : t('Сохранить параметры поиска — когда всё настроено')}
        onClick={() => {
          if (!request) return;
          setTitle(`${listTitle(request.sourceId)} → ${listTitle(request.targetId)}`.slice(0, 80));
          setDialog('save');
        }}
      >
        <Save size={16} />
      </button>
      <button type="button" className={iconButton} title={t('Загрузить сохранённые параметры поиска')} onClick={() => setDialog('load')}>
        <FolderOpen size={16} />
      </button>

      <Dialog open={dialog === 'save'} onOpenChange={(open) => !open && setDialog(null)} title={t('Сохранить параметры поиска')}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <Field label={t('Название')} hint={t('Сохраняются оба списка, варианты поиска, отбор строк, колонки и фильтр. Видны сохранённые параметры только вам.')}>
            <Input autoFocus value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          {same && <WarnNote>{t('Параметры с таким названием уже сохранены — они будут заменены.')}</WarnNote>}
          {full && <WarnNote>{t('Сохранено уже {n} наборов параметров — больше нельзя. Удалите ненужные в окне загрузки.', { n: presets.length })}</WarnNote>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setDialog(null)}>{t('Отмена')}</Button>
            <Button type="submit" variant="primary" disabled={!title.trim() || full}>{same ? t('Заменить') : t('Сохранить')}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={dialog === 'load'} onOpenChange={(open) => !open && setDialog(null)} title={t('Загрузить параметры поиска')}>
        {presets.length ? (
          <ul className="max-h-[60vh] space-y-1.5 overflow-y-auto">
            {presets.map((p) => {
              const params = listPresetParams(p);
              return (
                <li key={p.id} className="group flex items-center gap-2 rounded-lg border border-line px-3 py-2 transition hover:border-mint/40">
                  <button
                    type="button"
                    disabled={!params}
                    title={params ? t('Загрузить эти параметры') : undefined}
                    className="min-w-0 flex-1 cursor-pointer text-left disabled:cursor-not-allowed disabled:opacity-60"
                    onClick={() => {
                      if (!params) return;
                      onLoad(params);
                      setDialog(null);
                      toast(t('Параметры поиска загружены: «{title}»', { title: p.title }));
                    }}
                  >
                    <div className="truncate text-sm font-semibold">{p.title}</div>
                    <div className="truncate font-mono text-[11px] text-mute">
                      {new Date(p.savedAt).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })}
                      {' · '}
                      {params ? `${listTitle(params.sourceId)} → ${listTitle(params.targetId)}` : t('Параметры устарели — загрузить нельзя')}
                    </div>
                  </button>
                  <ConfirmDeleteBtn
                    title={t('Удалить сохранённые параметры')}
                    className="opacity-100!"
                    onConfirm={() => update({ listSearchPresets: presets.filter((x) => x.id !== p.id) })}
                  />
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-mute">{t('Сохранённых параметров пока нет. Настройте поиск и нажмите кнопку сохранения.')}</p>
        )}
      </Dialog>
    </>
  );
}
