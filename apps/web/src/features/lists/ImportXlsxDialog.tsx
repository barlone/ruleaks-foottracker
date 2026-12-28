import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { ATTR_TYPES, LIST_AUX_TYPES, LIST_MAX_CELL, LIST_MAX_COLUMNS, LIST_MAX_ROWS, listOpenColumns, newId } from '@ft/shared';
import { ProcessDialog } from '../../components/ProgressDialog.tsx';
import { isCancelled, useProcess } from '../../components/process.ts';
import { Button, Dialog, Field, FilePicker, Select, Spinner, WarnNote } from '../../components/ui.tsx';
import { trpc } from '../../lib/trpc.ts';
import { errorText } from '../../lib/errors.ts';
import { toast } from '../../lib/toast.ts';
import { t, tn } from '../../lib/i18n.ts';
import { GlyphSelect } from '../../components/GlyphSelect.tsx';
import { attrGlyph } from '../../lib/attrGlyphs.ts';
import { defaultTargets, fileColumns, guessHeader, planImport, type ImportTarget } from './importXlsx.ts';
import { useRowQueue } from './rowQueue.ts';
import { columnTitle, columnTypeLabel, rowsLimitText, type ListData } from './lists.ts';
import { BadXlsx, readXlsx, type XlsxSheet } from './xlsxRead.ts';
import { readCsv, type CsvEncoding } from './csvRead.ts';
import { CSV_AUTO, CsvSettings, type CsvOptions } from './CsvSettings.tsx';

// Импорт строк в список из книги Excel или файла CSV. Файл читается в браузере (xlsxRead.ts, csvRead.ts), на сервер
// уходят только строки списка. У CSV сначала — настройки чтения с просмотром первых строк (CsvSettings.tsx). Колонки файла сопоставляются колонкам списка: по совпавшему заголовку — сами, остальные выбирает
// пользователь; колонку файла можно не брать или завести под неё новую колонку списка нужного типа.

const MAX_FILE = 30 * 1024 * 1024;
/** Строк в одном запросе. */
const CHUNK = 1000;

/** Книга Excel — по содержимому (ZIP или старый .xls) либо по имени: испорченная книга — не повод читать её как текст. */
const isBook = (name: string, b: Uint8Array) =>
  /\.xls[xmb]?$/i.test(name) || (b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4) || (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0);

export function ImportXlsxDialog({ list, onClose, onDone }: { list: ListData; onClose: () => void; onDone: () => void }) {
  const utils = trpc.useUtils();
  const queue = useRowQueue(list.id);
  const process = useProcess();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sheets, setSheets] = useState<XlsxSheet[] | null>(null);
  const [sheetAt, setSheetAt] = useState(0);
  /** null — как угадано по первой строке листа. */
  const [header, setHeader] = useState<boolean | null>(null);
  /** null — сопоставление по умолчанию (по заголовкам). */
  /** Переносить заливку ячеек. */
  const [withFills, setWithFills] = useState(true);
  const [chosen, setChosen] = useState<ImportTarget[] | null>(null);

  /** Файл CSV и как его читать; null — книга Excel. */
  const [csv, setCsv] = useState<{ bytes: Uint8Array; options: CsvOptions } | null>(null);
  /** Открыты настройки CSV, а не сопоставление колонок. */
  const [tuning, setTuning] = useState(false);
  /** С какими настройками прочитан sheets: вернулись в настройки и ничего не меняли — файл не перечитывается. */
  const readAs = useRef('');

  // Большая книга читается долго: закрытое окно чтение прекращает.
  const reader = useRef<AbortController | null>(null);
  useEffect(() => () => reader.current?.abort(), []);

  const sheet = tuning ? undefined : sheets?.[sheetAt];
  const hasHeader = sheet ? header ?? guessHeader(sheet) : false;
  const cols = useMemo(() => (sheet ? fileColumns(sheet, hasHeader) : []), [sheet, hasHeader]);
  // В неизменяемые колонки импорт не пишет.
  const open = useMemo(() => listOpenColumns(list.columns), [list.columns]);
  const targets = useMemo(() => chosen ?? defaultTargets(cols, open), [chosen, cols, open]);
  const plan = useMemo(() => (sheet ? planImport(sheet, hasHeader, cols, targets, open, withFills) : null), [sheet, hasHeader, cols, targets, open, withFills]);

  const onFile = async (file: File | undefined) => {
    setSheets(null);
    setSheetAt(0);
    setHeader(null);
    setChosen(null);
    setError(null);
    setCsv(null);
    setTuning(false);
    readAs.current = '';
    if (!file) return;
    if (file.size > MAX_FILE) return setError(t('Файл больше 30 МБ'));
    setReading(true);
    const ctrl = (reader.current = new AbortController());
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (ctrl.signal.aborted) return;
      if (!isBook(file.name, bytes)) {
        if (!bytes.length) return setError(t('В файле нет данных'));
        setCsv({ bytes, options: CSV_AUTO });
        setTuning(true);
        return;
      }
      const found = await readXlsx(file, ctrl.signal);
      if (found.length) setSheets(found);
      else setError(t('В книге нет данных'));
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setError(e instanceof BadXlsx ? t('Файл не читается как книга Excel. Нужен формат .xlsx (старый .xls откройте в Excel и сохраните как .xlsx)') : errorText(e));
    } finally {
      setReading(false);
    }
  };

  const onCsvNext = async (o: { encoding: CsvEncoding; delimiter: string; header: boolean }) => {
    if (!csv) return;
    const key = JSON.stringify([o.encoding, o.delimiter]);
    // Тот же файл, прочитанный так же, остаётся тем же листом: сопоставление и id уже добавленных строк — прежние.
    if (readAs.current !== key || !sheets) {
      setReading(true);
      setError(null);
      const ctrl = (reader.current = new AbortController());
      try {
        setSheets([await readCsv(csv.bytes, o.encoding, o.delimiter, ctrl.signal)]);
        setSheetAt(0);
        setChosen(null);
        readAs.current = key;
      } catch (e) {
        if (!ctrl.signal.aborted) setError(errorText(e));
        return;
      } finally {
        setReading(false);
      }
    }
    if (header !== o.header) setChosen(null);
    setHeader(o.header);
    setTuning(false);
  };

  // id строк — одни на всё время работы с этим листом: повтор после сбоя или отмены шлёт уже добавленные строки с
  // прежними id, и сервер их пропускает (вставка по занятому id ничего не добавляет) — дублей нет.
  // Другое сопоставление колонок — другие строки: со старыми id сервер пропустил бы их молча.
  const [mapping, setMapping] = useState(0);
  const rowIds = useMemo(() => [] as string[], [sheet, hasHeader, mapping]);

  // Добавленные прерванной загрузкой строки второй раз места не займут.
  const added = useMemo(() => {
    const mine = new Set(rowIds);
    return mine.size ? list.rows.filter((r) => mine.has(r.id)).length : 0;
  }, [rowIds, list.rows]);
  const tooManyRows = !!plan && list.rows.length + plan.rows.length - added > LIST_MAX_ROWS;
  const tooManyColumns = !!plan && list.columns.length + plan.created.length > LIST_MAX_COLUMNS;
  const ready = !!plan && plan.rows.length > 0 && !plan.clashes.length && !tooManyRows && !tooManyColumns;

  const run = async () => {
    if (!plan || !ready) return;
    const { id } = list;
    const total = plan.rows.length;
    try {
      await process.run(
        t('Импорт из файла'),
        // После ещё не отправленных правок строк и вместо перезагрузок списка на ходу (rowQueue.ts).
        (p) => queue.run(async () => {
          if (plan.created.length) {
            p.set({ status: t('Добавляю колонки в список…') });
            const saved = await utils.client.lists.saveColumns.mutate({ id, version: list.version, columns: [...list.columns, ...plan.created.map((c) => c.column)] }, { signal: p.signal });
            queue.patch(() => saved);
            // Колонки уже в списке: повтор после ошибки или отмены не заведёт их второй раз.
            setChosen(targets.map((target, i): ImportTarget => {
              const made = plan.created.find((c) => c.index === cols[i]!.index);
              return made ? `col:${made.column.id}` : target;
            }));
          }
          for (let i = 0; i < total; i += CHUNK) {
            p.set({ value: i / total, status: t('Добавлено строк: {n} из {total}', { n: i, total }) });
            while (rowIds.length < total) rowIds.push(newId());
            const rows = plan.rows.slice(i, i + CHUNK).map((cells, k) => ({ id: rowIds[i + k]!, cells }));
            await utils.client.lists.addRows.mutate({ id, rows }, { signal: p.signal });
          }
        }),
        { cancellable: true },
      );
      toast(tn(total, 'Импортирована {n} строка|Импортированы {n} строки|Импортировано {n} строк'));
      onDone();
    } catch (e) {
      toast(isCancelled(e) ? t('Импорт прерван: уже добавленные строки остались в списке') : errorText(e), 'error');
    } finally {
      queue.reload();
      void utils.lists.list.invalidate();
    }
  };

  return (
    <Dialog open onOpenChange={(v) => !v && !process.state && onClose()} title={t('Импорт из файла')} width="max-w-4xl">
      <div className="space-y-4">
        <Field label={t('Книга Excel (.xlsx) или файл CSV')}>
          <FilePicker accept=".xlsx,.csv,.tsv,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={reading} onFiles={(files) => void onFile(files[0])} />
        </Field>
        {reading && <div className="flex items-center gap-2 font-mono text-xs text-dim"><Spinner /> {t('Читаю файл…')}</div>}
        {error && <div className="font-mono text-xs text-danger">{error}</div>}

        {csv && tuning && (
          <CsvSettings
            bytes={csv.bytes}
            options={csv.options}
            onChange={(options) => setCsv({ ...csv, options })}
            busy={reading}
            onCancel={onClose}
            onNext={(o) => void onCsvNext(o)}
          />
        )}

        {sheet && plan && (
          <>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              {sheets!.length > 1 && (
                <label className="flex items-center gap-2 text-sm">
                  <span className="text-dim">{t('Лист')}</span>
                  <Select
                    value={sheetAt}
                    onChange={(e) => {
                      setSheetAt(Number(e.target.value));
                      setHeader(null);
                      setChosen(null);
                    }}
                    className="h-9!"
                  >
                    {sheets!.map((s, i) => <option key={i} value={i}>{s.name}</option>)}
                  </Select>
                </label>
              )}
              {!csv && (
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={hasHeader}
                    onChange={(e) => {
                      setHeader(e.target.checked);
                      setChosen(null);
                    }}
                    className="accent-[var(--color-mint)]"
                  />
                  {t('Первая строка — заголовки колонок')}
                </label>
              )}
            </div>

            <div className="max-h-[45vh] overflow-auto rounded-xl border border-line">
              <div className="grid grid-cols-[minmax(0,14rem)_minmax(0,1fr)_1.25rem_17rem] items-center gap-x-3 border-b border-line bg-panel px-3 py-2 font-mono text-[11px] uppercase tracking-wider text-mute">
                <span>{t('Колонка файла')}</span>
                <span>{t('Примеры значений')}</span>
                <span />
                <span>{t('Колонка списка')}</span>
              </div>
              {cols.map((c, i) => {
                const target = targets[i] ?? 'skip';
                const clash = target.startsWith('col:') && plan.clashes.includes(target.slice(4));
                return (
                  <div key={c.index} className="grid grid-cols-[minmax(0,14rem)_minmax(0,1fr)_1.25rem_17rem] items-center gap-x-3 border-b border-line-soft px-3 py-1.5 last:border-0">
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="shrink-0 font-mono text-[11px] text-mute">{c.letter}</span>
                      <span className="truncate text-sm font-semibold" title={c.header || undefined}>{c.header || t('без заголовка')}</span>
                    </span>
                    <span className="flex min-w-0 items-center gap-2 font-mono text-xs text-dim">
                      {c.fills.map((f) => <span key={f} className="size-3 shrink-0 rounded-full border border-text/20" style={{ background: f }} title={f} />)}
                      <span className="truncate" title={c.samples.join(' · ') || undefined}>{c.samples.join(' · ') || (c.fills.length ? '' : t('пусто'))}</span>
                    </span>
                    <ArrowRight size={14} className={target === 'skip' ? 'text-mute/40' : 'text-mint'} />
                    <GlyphSelect
                      value={target}
                      onChange={(v) => {
                        setChosen(targets.map((x, j) => (j === i ? (v as ImportTarget) : x)));
                        setMapping((n) => n + 1);
                      }}
                      className={`h-9! w-full ${clash ? 'border-danger!' : ''} ${target === 'skip' ? 'text-mute!' : ''}`}
                      items={[
                        { value: 'skip', label: t('— не импортировать —') },
                        ...(open.length > 0
                          ? [
                              { group: t('Колонки списка') },
                              ...open.map((lc) => ({
                                value: `col:${lc.id}`,
                                label: lc.title ? `${lc.title} (${columnTypeLabel(lc.type)})` : columnTitle(lc),
                                icon: attrGlyph(lc.type),
                              })),
                            ]
                          : []),
                        { group: t('Новая колонка: вспомогательная') },
                        ...LIST_AUX_TYPES.map((x) => ({ value: `new:${x.key}`, label: t(x.label), icon: attrGlyph(x.key) })),
                        { group: t('Новая колонка: атрибут') },
                        ...ATTR_TYPES.map((x) => ({ value: `new:${x.key}`, label: t(x.label), icon: attrGlyph(x.key) })),
                      ]}
                    />
                  </div>
                );
              })}
            </div>

            {plan.filled > 0 && (
              <label className="flex w-fit cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={withFills}
                  onChange={(e) => {
                    setWithFills(e.target.checked);
                    setMapping((n) => n + 1);
                  }}
                  className="accent-[var(--color-mint)]"
                />
                {t('Переносить заливку ячеек')} <span className="font-mono text-xs text-mute">{plan.filled}</span>
              </label>
            )}
            {plan.invalid > 0 && <WarnNote>{tn(plan.invalid, '{n} значение не подходит для PIndex (нужно целое число) и не будет импортировано|{n} значения не подходят для PIndex (нужно целое число) и не будут импортированы|{n} значений не подходят для PIndex (нужно целое число) и не будут импортированы')}</WarnNote>}
            {plan.clashes.length > 0 && <WarnNote>{t('В одну колонку списка назначено несколько колонок файла — оставьте одну')}</WarnNote>}
            {tooManyRows && <WarnNote>{rowsLimitText()}</WarnNote>}
            {tooManyColumns && <WarnNote>{t('В списке не может быть больше {n} колонок', { n: LIST_MAX_COLUMNS })}</WarnNote>}
            {plan.cut > 0 && <WarnNote>{tn(plan.cut, '{n} ячейка длиннее {max} знаков — лишнее будет отброшено|{n} ячейки длиннее {max} знаков — лишнее будет отброшено|{n} ячеек длиннее {max} знаков — лишнее будет отброшено', { max: LIST_MAX_CELL })}</WarnNote>}
            {sheet.truncated && <WarnNote>{csv ? t('Файл прочитан не полностью: в нём слишком много строк или колонок') : t('Лист прочитан не полностью: в нём слишком много строк или колонок')}</WarnNote>}

            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <span className="font-mono text-xs text-dim">
                {targets.every((x) => x === 'skip') ? t('Выберите, в какие колонки списка попадут колонки файла') : (
                  <>
                    {tn(plan.rows.length, 'будет добавлена {n} строка|будут добавлены {n} строки|будет добавлено {n} строк')}
                    {plan.created.length > 0 && ` · ${tn(plan.created.length, '{n} новая колонка|{n} новые колонки|{n} новых колонок')}`}
                    {plan.empty > 0 && ` · ${tn(plan.empty, '{n} пустая строка пропущена|{n} пустые строки пропущены|{n} пустых строк пропущено')}`}
                  </>
                )}
              </span>
              <div className="ml-auto flex gap-2">
                {csv && <Button variant="ghost" onClick={() => setTuning(true)}>{t('Назад')}</Button>}
                <Button variant="ghost" onClick={onClose}>{t('Отмена')}</Button>
                <Button variant="primary" disabled={!ready} onClick={() => void run()}>{t('Импортировать')}</Button>
              </div>
            </div>
          </>
        )}
      </div>
      <ProcessDialog process={process} />
    </Dialog>
  );
}
