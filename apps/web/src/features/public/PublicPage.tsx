import { useParams } from '@tanstack/react-router';
import { Empty, Spinner } from '../../components/ui.tsx';
import { errorText } from '../../lib/errors.ts';
import { trpc } from '../../lib/trpc.ts';
import { ObjectPage } from './ObjectPage.tsx';
import { onPdf, readerQuery } from './reader.ts';

// Публичная страница (/p/<токен>): объект открыт любому по ссылке — одинаково для всех, и для вошедших.

export function PublicPage() {
  const { token } = useParams({ from: '/p/$token' });
  const q = trpc.publicLink.get.useQuery({ token }, readerQuery);
  const pdf = trpc.publicLink.exportPdf.useMutation(onPdf);
  if (q.isLoading) return <div className="grid h-full place-items-center"><Spinner className="size-6" /></div>;
  if (!q.data) return <div className="grid h-full place-items-center p-6"><Empty>{errorText(q.error)}</Empty></div>;
  return <ObjectPage page={q.data} pdf={{ run: () => pdf.mutate({ token }), busy: pdf.isPending }} />;
}
