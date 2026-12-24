import { useMemo, useState } from 'react';
import { clsx } from 'clsx';
import { Button, Input, Select, WarnNote } from '../../components/ui.tsx';
import { t, tn } from '../../lib/i18n.ts';
import { guessHeader } from './importXlsx.ts';
import { colLetter } from './xlsxRead.ts';
import { CSV_DELIMITERS, CSV_ENCODINGS, CSV_PREVIEW_ROWS, goodDelimiter, guessEncoding, previewCsv, type CsvEncoding } from './csvRead.ts';

/** Как читать файл CSV; null — как угадано по содержимому. */
export interface CsvOptions {
  encoding: CsvEncoding | null;
  delimiter: string | null;
  header: boolean | null;
}
export const CSV_AUTO: CsvOptions = { encoding: null, delimiter: null, header: null };

/** Настройки чтения CSV и первые строки файла с ними — перед сопоставлением колонок (ImportXlsxDialog). */
export function CsvSettings({
  bytes, options, onChange, busy, onCancel, onNext,
}: {
  bytes: Uint8Array;
  options: CsvOptions;
  onChange: (next: CsvOptions) => void;
  busy: boolean;
  onCancel: () => void;
  onNext: (chosen: { encoding: CsvEncoding; delimiter: string; header: boolean }) => void;
}) {
  const guessed = useMemo(() => guessEncoding(bytes), [bytes]);
  const encoding = options.encoding ?? guessed;
  const badDelimiter = options.delimiter !== null && !goodDelimiter(options.delimiter);
  const preview = useMemo(
    () => (badDelimiter ? null : previewCsv(bytes, encoding, options.delimiter)),
    [bytes, encoding, options.delimiter, badDelimiter],
  );
  const delimiter = options.delimiter ?? preview?.delimiter ?? '';
  const listed = CSV_DELIMITERS.some((d) => d.key === delimiter);
  /** Выбран «другой» разделитель: поле остаётся открытым, даже если в него ввели один из обычных. */
  const [custom, setCustom] = useState(!listed);
  const own = custom || !listed;
  const sheet = preview?.sheet;
  const header = options.header ?? (sheet ? guessHeader(sheet) : false);
  const rows = sheet ? sheet.rows.slice(header ? 1 : 0, (header ? 1 : 0) + CSV_PREVIEW_ROWS) : [];

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <label className="flex items-center gap-2 text-sm">
          <span className="text-dim">{t('Кодировка')}</span>
          <Select value={encoding} onChange={(e) => onChange({ ...options, encoding: e.target.value as CsvEncoding })} className="h-9!">
            {CSV_ENCODINGS.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
          </Select>
        </label>
        <div className="flex items-center gap-2 text-sm">
          <label className="flex items-center gap-2">
            <span className="text-dim">{t('Разделитель')}</span>
            <Select
              value={own ? 'own' : delimiter}
              onChange={(e) => {
                const own = e.target.value === 'own';
                setCustom(own);
                onChange({ ...options, delimiter: own ? '' : e.target.value });
              }}
              className="h-9!"
            >
              {CSV_DELIMITERS.map((d) => <option key={d.key} value={d.key}>{t(d.label)}</option>)}
              <option value="own">{t('другой…')}</option>
            </Select>
          </label>
          {own && (
            <Input
              autoFocus
              value={delimiter}
              maxLength={1}
              aria-label={t('Символ-разделитель')}
              title={t('Символ-разделитель')}
              onChange={(e) => onChange({ ...options, delimiter: e.target.value })}
              className="h-9! w-12! text-center font-mono"
            />
          )}
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" checked={header} onChange={(e) => onChange({ ...options, header: e.target.checked })} className="accent-[var(--color-mint)]" />
          {t('Первая строка — заголовки колонок')}
        </label>
      </div>

      {badDelimiter && <WarnNote>{t('Введите символ-разделитель — один знак, кроме кавычки')}</WarnNote>}
      {preview?.broken && <WarnNote>{t('Часть символов в этой кодировке не читается — попробуйте другую')}</WarnNote>}
      {sheet && sheet.width === 0 && <WarnNote>{t('В файле нет данных')}</WarnNote>}

      {sheet && sheet.width > 0 && (
        <>
          <div className="font-mono text-xs text-dim">
            {t('Просмотр: первые {n} строк', { n: CSV_PREVIEW_ROWS })} · {tn(sheet.width, '{n} колонка|{n} колонки|{n} колонок')}
          </div>
          <div className="max-h-[45vh] overflow-auto rounded-xl border border-line">
            <table className="border-separate border-spacing-0 text-xs">
              <thead className="sticky top-0 bg-panel">
                <tr>
                  <th className="border-b border-r border-line px-2 py-1.5" />
                  {Array.from({ length: sheet.width }, (_, i) => (
                    <th key={i} className="max-w-64 border-b border-r border-line px-2 py-1.5 text-left font-normal">
                      <span className="font-mono text-[11px] text-mute">{colLetter(i)}</span>
                      {header && <span className="ml-2 font-semibold text-text" title={sheet.rows[0]![i]}>{sheet.rows[0]![i]!.slice(0, 60)}</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, n) => (
                  <tr key={n}>
                    <td className="border-b border-r border-line-soft px-2 py-1 text-right font-mono text-[11px] text-mute">{n + 1}</td>
                    {r.map((v, i) => (
                      <td key={i} title={v.length > 30 ? v.slice(0, 500) : undefined} className={clsx('max-w-64 truncate border-b border-r border-line-soft px-2 py-1', !v && 'text-mute')}>
                        {v.slice(0, 200)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>{t('Отмена')}</Button>
        <Button variant="primary" disabled={busy || !sheet?.width} onClick={() => onNext({ encoding, delimiter, header })}>{t('Далее')}</Button>
      </div>
    </>
  );
}
