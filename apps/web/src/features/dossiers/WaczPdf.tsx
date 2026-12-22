import { useEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import type { WaczPdfLayout, WaczPdfView } from '@ft/shared';
import { ProgressDialog } from '../../components/ProgressDialog.tsx';
import { Button, Dialog, Field, Segmented, Spinner, WarnNote } from '../../components/ui.tsx';
import { codeText, errorText } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';
import { useWaczPdf, waczPdfActive } from './siteArchive.ts';

// PDF главной страницы WACZ сохранённого архива: служба архивации воспроизводит страницу из файла и печатает её, сайт
// добавляет PDF в ту же запись (routers/siteArchive.ts → archive/waczPdf.ts).

type Target = { dossierId: string; itemId: string; archiveId: string };

const STAGE: Record<WaczPdfView['state'], string> = {
  queued: 'В очереди службы архивации',
  running: 'Служба открывает страницу из архива и печатает её',
  saving: 'PDF сохраняется',
  done: 'Готово',
  failed: 'Не получилось',
};

export function LayoutField({ value, onChange }: { value: WaczPdfLayout; onChange: (v: WaczPdfLayout) => void }) {
  return (
    <Field group label={t('Вёрстка PDF')} hint={value === 'a4' ? t('Страница разбивается на листы A4 — удобно печатать') : t('Вся страница одним длинным листом, как на экране; очень длинная — всё равно листами A4')}>
      <Segmented value={value} onChange={onChange} options={[{ value: 'a4', label: t('Листы A4') }, { value: 'single', label: t('Одной страницей') }]} />
    </Field>
  );
}

/** Окно хода печати; onEnd — печать кончилась (об успехе уже сказано всплывающим сообщением, досье перечитано). */
export function WaczPdfProgress({ pdf, onEnd }: { pdf: ReturnType<typeof useWaczPdf>; onEnd: (v: WaczPdfView) => void }) {
  const utils = trpc.useUtils();
  const started = useRef<number | null>(null);
  const v = pdf.view;
  const running = waczPdfActive(v);
  if (running && started.current === null) started.current = Date.now();
  useEffect(() => {
    if (!v || running) return;
    started.current = null;
    if (v.state === 'done') {
      void utils.dossiers.get.invalidate();
      void utils.userStorage.status.invalidate();
      toast(v.saved === 'drive' ? t('PDF из WACZ добавлен к архиву — сохранён на ваш Google Диск') : t('PDF из WACZ добавлен к архиву'));
    }
    onEnd(v);
  }, [v?.id, v?.state]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <ProgressDialog
      open={running}
      title={t('PDF из WACZ')}
      value={null}
      status={v ? t(STAGE[v.state]) : ''}
      detail={v?.state === 'queued' ? t('служба печатает по одной странице за раз') : undefined}
      startedAt={started.current}
      onCancel={pdf.cancel}
    />
  );
}

/** Сделать PDF из WACZ записи (кнопка у сохранённого архива). */
export function WaczPdfDialog({ target, pageUrl, onClose }: { target: Target | null; pageUrl: string | null; onClose: () => void }) {
  const [layout, setLayout] = useState<WaczPdfLayout>('a4');
  const [error, setError] = useState<string | null>(null);
  const pdf = useWaczPdf(target);
  const close = () => {
    pdf.reset();
    setError(null);
    onClose();
  };
  return (
    <>
      <Dialog open={!!target && !waczPdfActive(pdf.view)} onOpenChange={(o) => !o && close()} title={t('PDF из WACZ')}>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setError(null); pdf.start(layout); }}>
          <p className="text-sm text-dim">
            {t('Служба архивации откроет страницу из этого WACZ без выхода в интернет и напечатает её в PDF. PDF добавится к этому же архиву.')}
          </p>
          {pageUrl && <div className="truncate font-mono text-xs text-mint" title={pageUrl}>{pageUrl}</div>}
          <LayoutField value={layout} onChange={setLayout} />
          <div className="text-xs text-mute">
            {t('PDF сохраняется в хранилище сервера в счёт вашей квоты; без квоты — на ваш Google Диск, если архив ваш и Диск подключён.')}
          </div>
          {(error || pdf.error) && <WarnNote>{error ?? errorText(pdf.error)}</WarnNote>}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={close}>{t('Закрыть')}</Button>
            <Button type="submit" variant="primary" disabled={pdf.starting}>{pdf.starting ? <Spinner /> : <FileText size={13} />} {t('Сделать PDF')}</Button>
          </div>
        </form>
      </Dialog>
      <WaczPdfProgress
        pdf={pdf}
        onEnd={(v) => {
          if (v.state === 'done') close();
          else {
            if (v.error !== 'ARCHIVE_CANCELLED') setError(codeText(v.error ?? 'WACZ_PDF_FAILED'));
            pdf.reset();
          }
        }}
      />
    </>
  );
}
