import { useState } from 'react';
import { FolderOpen, Save } from 'lucide-react';
import { LIST_MAX_COLUMNS, LIST_TEMPLATES_MAX, applyListTemplate, listTemplateColumns, newId, type ListColumn, type ListTemplate } from '@ft/shared';
import { Button, ConfirmDeleteBtn, Dialog, Field, Input, Segmented, WarnNote } from '../../components/ui.tsx';
import { locale, t, tn } from '../../lib/i18n.ts';
import { useUserSettings } from '../../lib/settings.ts';
import { toast } from '../../lib/toast.ts';
import { columnTitle } from './lists.ts';

// Шаблоны структуры списков: личные наборы колонок (название + тип) в настройках пользователя (settings.listTemplates).
// Шаблон попадает в черновик структуры: на сервер он уйдёт кнопкой «Сохранить структуру», как и любая правка колонок.

/** Названия без учёта регистра и крайних пробелов — одно название. */
const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Заменить структуру или только добавить недостающие колонки; hint — что будет при выбранном варианте. */
export function StructureModeSwitch({ value, onChange, hint }: { value: 'replace' | 'append'; onChange: (v: 'replace' | 'append') => void; hint: string }) {
  return (
    <div className="space-y-2">
      <Segmented
        value={value}
        onChange={onChange}
        options={[
          { value: 'replace', label: t('Заменить структуру') },
          { value: 'append', label: t('Добавить недостающие') },
        ]}
      />
      <p className="text-xs text-dim">{hint}</p>
    </div>
  );
}

/** columns — структура на экране (с несохранёнными правками); onApply — null, если список нельзя править. */
export function StructureTemplateButtons({ columns, listTitle, onApply }: {
  columns: ListColumn[];
  listTitle: string;
  onApply: ((columns: ListColumn[]) => void) | null;
}) {
  const { settings, update } = useUserSettings();
  const templates = settings.listTemplates;
  const [dialog, setDialog] = useState<'save' | 'load' | null>(null);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<'replace' | 'append'>('replace');

  const same = templates.find((x) => sameTitle(x.title, title));
  const full = templates.length >= LIST_TEMPLATES_MAX && !same;
  const save = () => {
    const name = title.trim();
    if (!name || full || !columns.length) return;
    const saved: ListTemplate = {
      id: same?.id ?? newId(),
      title: name,
      savedAt: new Date().toISOString(),
      columns: columns.map((c) => ({ title: c.title.trim(), type: c.type })),
    };
    update(
      { listTemplates: [saved, ...templates.filter((x) => x.id !== saved.id)] },
      { onSuccess: () => toast(t('Шаблон структуры сохранён: «{title}»', { title: name })) },
    );
    setDialog(null);
  };

  return (
    <>
      <Button
        disabled={!columns.length}
        title={columns.length ? t('Запомнить названия и типы колонок, без данных') : t('В структуре пока нет колонок')}
        onClick={() => {
          setTitle(listTitle.slice(0, 80));
          setDialog('save');
        }}
      >
        <Save size={16} /> {t('Сохранить как шаблон')}
      </Button>
      {onApply && (
        <Button
          onClick={() => {
            setMode('replace');
            setDialog('load');
          }}
        >
          <FolderOpen size={16} /> {t('Создать по шаблону')}
        </Button>
      )}

      <Dialog open={dialog === 'save'} onOpenChange={(open) => !open && setDialog(null)} title={t('Сохранить структуру как шаблон')}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <Field label={t('Название')} hint={t('Сохраняются названия, типы и порядок колонок — без данных. Шаблоны видны только вам и доступны во всех списках.')}>
            <Input autoFocus value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          {same && <WarnNote>{t('Шаблон с таким названием уже есть — он будет заменён.')}</WarnNote>}
          {full && <WarnNote>{t('Сохранено уже {n} шаблонов — больше нельзя. Удалите ненужные в окне «Создать по шаблону».', { n: templates.length })}</WarnNote>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setDialog(null)}>{t('Отмена')}</Button>
            <Button type="submit" variant="primary" disabled={!title.trim() || full}>{same ? t('Заменить') : t('Сохранить')}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={dialog === 'load'} onOpenChange={(open) => !open && setDialog(null)} title={t('Создать структуру по шаблону')}>
        {templates.length ? (
          <div className="space-y-4">
            {columns.length > 0 && (
              <StructureModeSwitch
                value={mode}
                onChange={setMode}
                hint={mode === 'replace'
                  ? t('Колонки будут как в шаблоне. Колонки с теми же названием и типом сохранят данные, остальные удалятся.')
                  : t('Нынешние колонки останутся, в конец добавятся те колонки шаблона, которых ещё нет.')}
              />
            )}
            <ul className="max-h-[60vh] space-y-1.5 overflow-y-auto">
              {templates.map((x) => {
                const known = listTemplateColumns(x);
                const next = applyListTemplate(columns, x, mode, columnTitle);
                const tooMany = next.length > LIST_MAX_COLUMNS;
                return (
                  <li key={x.id} className="group flex items-center gap-2 rounded-lg border border-line px-3 py-2 transition hover:border-mint/40">
                    <button
                      type="button"
                      disabled={!known.length || tooMany}
                      title={tooMany ? t('Получится больше {n} колонок', { n: LIST_MAX_COLUMNS }) : known.map(columnTitle).join(', ')}
                      className="min-w-0 flex-1 cursor-pointer text-left disabled:cursor-not-allowed disabled:opacity-60"
                      onClick={() => {
                        onApply?.(next);
                        setDialog(null);
                      }}
                    >
                      <div className="truncate text-sm font-semibold">{x.title}</div>
                      <div className="truncate text-xs text-dim">{known.length ? known.map(columnTitle).join(', ') : t('Шаблон устарел — применить нельзя')}</div>
                      <div className="truncate font-mono text-[11px] text-mute">
                        {new Date(x.savedAt).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })}
                        {' · '}
                        {known.length} {tn(known.length, 'колонка|колонки|колонок')}
                      </div>
                    </button>
                    <ConfirmDeleteBtn
                      title={t('Удалить шаблон')}
                      className="opacity-100!"
                      onConfirm={() => update({ listTemplates: templates.filter((y) => y.id !== x.id) })}
                    />
                  </li>
                );
              })}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-mute">{t('Шаблонов пока нет. Настройте колонки и нажмите «Сохранить как шаблон».')}</p>
        )}
      </Dialog>
    </>
  );
}
