import { TRPCClientError } from '@trpc/client';
import { download } from '../../lib/download.ts';
import { errorText } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';

// Общее у страниц для читателя без учётной записи: публичной и гостевой.

/** Мест для таких чтений на сервере немного: занято — пробуем ещё, остальные отказы — сразу на экран. */
export const readerQuery = {
  staleTime: 60_000,
  retry: (n: number, e: unknown) => n < 4 && (!(e instanceof TRPCClientError) || !e.data?.httpStatus || e.data.httpStatus >= 500 || e.data.httpStatus === 429),
  trpc: { context: { alone: true } },
};

export const onPdf = {
  onSuccess: (r: { fileName: string; data: string }) => {
    download(r.fileName, r.data, 'application/pdf');
    toast(t('Файл «{name}» сохранён', { name: r.fileName }));
  },
  onError: (e: unknown) => toast(errorText(e), 'error'),
};
