import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink, httpLink, splitLink, TRPCClientError } from '@trpc/client';
import { RouterProvider } from '@tanstack/react-router';
import { trpc } from './lib/trpc.ts';
import { errorCode } from './lib/errors.ts';
import { loadLang, setLang, storedLang } from './lib/i18n.ts';
import { router } from './router.tsx';
import './styles.css';

function App() {
  const [queryClient] = useState(() => {
    // Сервер ответил «сессии нет» (истекла, вышли в другой вкладке, сменён пароль) на любой запрос или действие:
    // auth.me перечитывается — и вместо рабочего интерфейса, где всё отвечает ошибкой, открывается страница входа.
    const onError = (e: unknown) => {
      if (errorCode(e) === 'NO_SESSION') void client.invalidateQueries({ queryKey: [['auth', 'me']] });
    };
    const client: QueryClient =
      new QueryClient({
        queryCache: new QueryCache({ onError }),
        mutationCache: new MutationCache({ onError }),
        defaultOptions: {
          queries: {
            staleTime: 15_000,
            refetchOnWindowFocus: false,
            retry: (n, e) => !(e instanceof TRPCClientError && e.data?.httpStatus && e.data.httpStatus < 500) && n < 2,
          },
        },
      });
    return client;
  });
  const [trpcClient] = useState(() =>
    trpc.createClient({
      links: [
        // Пачка отвечает, когда готов её последний запрос: долгие запросы (context.alone) идут отдельно и никого не держат.
        splitLink({
          condition: (op) => op.context.alone === true,
          true: httpLink({ url: '/trpc', fetch: (u, o) => fetch(u, { ...o, credentials: 'include' }) }),
          false: httpBatchLink({ url: '/trpc', maxItems: 16, maxURLLength: 7600, fetch: (u, o) => fetch(u, { ...o, credentials: 'include' }) }),
        }),
      ],
    }),
  );
  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </trpc.Provider>
  );
}

// Язык последнего пользователя этого браузера — до первой отрисовки, чтобы страница не мигнула русским.
// Словарь не загрузился — русский; язык из настроек пользователя потом применит Root (AppShell).
const lang = storedLang();
loadLang(lang)
  .then(() => setLang(lang), () => {})
  .finally(() =>
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );
