import { createRootRoute, createRoute, createRouter, lazyRouteComponent, parseSearchWith, redirect, stringifySearchWith } from '@tanstack/react-router';
import { z } from 'zod';
import { Root } from './components/AppShell.tsx';
import { PageError, PageNotFound } from './components/PageError.tsx';
import { AttrSearchPage } from './features/search/AttrSearchPage.tsx';
import { TgSearchPage } from './features/search/TgSearchPage.tsx';
import { FuzzySearchPage } from './features/search/FuzzySearchPage.tsx';
import { DossiersPage } from './features/dossiers/DossiersPage.tsx';
import { InvestigationsPage } from './features/investigations/InvestigationsPage.tsx';
import { ListsPage } from './features/lists/ListsPage.tsx';

// Маршруты описаны в коде (не file-based), чтобы структура была видна в одном месте.
// Тяжёлые страницы (TipTap, React Flow, ELK) грузятся отдельными чанками.

const rootRoute = createRootRoute({ component: Root });

// Роутер разбирает значения из адреса как JSON: ?q=123456789 приходит числом, а не строкой.
// Набранная руками ссылка с цифрами не должна ронять страницу — приводим к строке.
const text = z.preprocess((v) => (v === undefined || v === null ? undefined : String(v)), z.string().optional());

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/search' });
  },
});

// Вход по ссылке из бота (подписанные параметры проверяет сервер).
export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  validateSearch: z.object({ tg: text, ts: text, n: text, sig: text, name: text, nick: text }),
  component: lazyRouteComponent(() => import('./components/LoginLinkPage.tsx'), 'LoginLinkPage'),
});

export const searchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search',
  // job — открытый поиск (у всех страниц поиска): с ним страница показывает его результат, а не ищет q заново.
  // from — id досье, из которого пришли по иконке «Искать»: в заголовке появляется возврат в него.
  // full — сохранённые данные поиска во весь экран: без бокового меню, формы и истории (AppShell, SearchLayout).
  validateSearch: z.object({
    kind: text, q: text, job: text, deep: z.boolean().optional().catch(undefined), from: text, full: z.boolean().optional().catch(undefined),
    // tab — вкладка: интерактивный поиск (по умолчанию) или поиск списком.
    tab: z.enum(['list']).optional().catch(undefined),
    // list — id списка, из ячейки которого пришли («Поиск по атрибуту»); row, col, top, find — место в нём (ListPlace).
    list: text, row: text, col: text, top: text, find: text,
  }),
  component: AttrSearchPage,
});

export const tgSearchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search/telegram',
  // list, row, col, top, find — место в списке, из ячейки которого пришли («Поиск в Telegram»), как у /search.
  validateSearch: z.object({ mode: text, q: text, job: text, list: text, row: text, col: text, top: text, find: text }),
  component: TgSearchPage,
});

// MapLibre — отдельным чанком.
export const geoSearchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search/geo',
  validateSearch: z.object({ q: text, job: text, full: z.boolean().optional().catch(undefined) }),
  component: lazyRouteComponent(() => import('./features/search/GeoSearchPage.tsx'), 'GeoSearchPage'),
});

export const pagesSearchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search/pages',
  validateSearch: z.object({ q: text, job: text }),
  component: lazyRouteComponent(() => import('./features/search/PagesSearchPage.tsx'), 'PagesSearchPage'),
});

export const emailSearchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search/email',
  // from — id досье, из которого пришли по «Исследовать» у атрибута-адреса: справа от заголовка — возврат в него.
  validateSearch: z.object({ q: text, job: text, from: text }),
  component: lazyRouteComponent(() => import('./features/search/EmailSearchPage.tsx'), 'EmailSearchPage'),
});

export const googleSearchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search/google',
  validateSearch: z.object({ mode: text, q: text, job: text }),
  component: lazyRouteComponent(() => import('./features/search/GoogleSearchPage.tsx'), 'GoogleSearchPage'),
});

export const vkSearchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search/vk',
  validateSearch: z.object({ tab: z.enum(['members']).optional().catch(undefined) }),
  component: lazyRouteComponent(() => import('./features/search/VkSearchPage.tsx'), 'VkSearchPage'),
});

export const fuzzySearchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search/fuzzy',
  validateSearch: z.object({ mode: text, q: text, job: text, vehicpart: text }),
  component: FuzzySearchPage,
});

export const dossiersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/dossiers',
  validateSearch: z.object({ scope: z.enum(['all', 'mine', 'shared']).optional().catch(undefined) }),
  component: DossiersPage,
});

export const dossierRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/dossiers/$id',
  // from — id группы, из которой открыли или создали это досье: справа от названия появляется возврат в неё.
  // inv — id расследования, из графа которого открыли досье (node — блок графа, invFull — редактор был во весь
  // экран): там же появляется возврат в это расследование, к тому же блоку.
  validateSearch: z.object({ from: text, inv: text, node: text, invFull: z.boolean().optional().catch(undefined) }),
  component: lazyRouteComponent(() => import('./features/dossiers/DossierPage.tsx'), 'DossierPage'),
});

export const investigationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/investigations',
  validateSearch: z.object({ scope: z.enum(['all', 'mine', 'shared', 'public']).optional().catch(undefined) }),
  component: InvestigationsPage,
});

export const investigationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/investigations/$id',
  // full — редактор связей во весь экран: без бокового меню, шапки расследования и вкладок (AppShell, InvestigationPage).
  validateSearch: z.object({ tab: z.enum(['graph', 'facts', 'hypotheses']).optional().catch(undefined), focus: text, full: z.boolean().optional().catch(undefined) }),
  component: lazyRouteComponent(() => import('./features/investigations/InvestigationPage.tsx'), 'InvestigationPage'),
});

export const listsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/lists',
  validateSearch: z.object({ scope: z.enum(['all', 'mine', 'shared']).optional().catch(undefined) }),
  component: ListsPage,
});

// tab — вкладка списка: без неё открываются «Данные», а у списка без колонок — «Структура».
// row, col, top, find — место в таблице данных, к которому вернулись из поиска (ListPlace).
export const listRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/lists/$id',
  validateSearch: z.object({ tab: z.enum(['structure', 'data', 'operations']).optional().catch(undefined), row: text, col: text, top: text, find: text }),
  component: lazyRouteComponent(() => import('./features/lists/ListPage.tsx'), 'ListPage'),
});

export const trackingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/trackings',
  component: lazyRouteComponent(() => import('./features/trackings/TrackingsPage.tsx'), 'TrackingsPage'),
});

// Раздел администратора (users.admin): системные настройки и возможности.
export const adminRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/admin',
  // section — «Система» (по умолчанию) или «Настройки»; tab — вкладка «Настроек».
  validateSearch: z.object({ section: z.enum(['system', 'settings']).optional().catch(undefined), tab: z.enum(['vk-tokens', 'funstat-tokens', 'archive-store']).optional().catch(undefined) }),
  component: lazyRouteComponent(() => import('./features/admin/AdminPage.tsx'), 'AdminPage'),
});

// Публичная страница досье, расследования или списка: без входа и без меню сайта (AppShell). tab, focus, full — у
// расследования, как на его обычной странице.
export const publicRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/p/$token',
  validateSearch: z.object({ tab: z.enum(['graph', 'facts', 'hypotheses']).optional().catch(undefined), focus: text, full: z.boolean().optional().catch(undefined) }),
  component: lazyRouteComponent(() => import('./features/public/PublicPage.tsx'), 'PublicPage'),
});

// Страница гостя: объект открыт одному человеку по Telegram ID. tg…nick — одноразовые параметры от бота.
export const guestRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/g/$code',
  validateSearch: z.object({
    tab: z.enum(['graph', 'facts', 'hypotheses']).optional().catch(undefined), focus: text, full: z.boolean().optional().catch(undefined),
    tg: text, ts: text, n: text, sig: text, name: text, nick: text,
  }),
  component: lazyRouteComponent(() => import('./features/public/GuestPage.tsx'), 'GuestPage'),
});

const routeTree = rootRoute.addChildren([
  indexRoute, loginRoute, searchRoute, tgSearchRoute, geoSearchRoute, pagesSearchRoute, emailSearchRoute, googleSearchRoute, vkSearchRoute, fuzzySearchRoute, dossiersRoute, dossierRoute, investigationsRoute, investigationRoute, listsRoute, listRoute, trackingsRoute, adminRoute, publicRoute, guestRoute,
]);

// Значения из адреса роутер разбирает как JSON. Длинное целое (Gaia ID — 21 цифра, номер карты) стало бы числом
// с потерей точности: 109687955485303406647 → 109687955485303400000, и поиск ушёл бы по чужому номеру — схема
// маршрута (text) приводит к строке уже испорченное число. Целое из 16+ цифр (больше 2^53) оставляем строкой;
// тот же разбор при записи адреса — такая строка пишется без кавычек. Телефоны (E.164 — до 15 цифр) не задеты.
const parseValue = (v: string): unknown => (/^-?\d{16,}$/.test(v) ? v : JSON.parse(v));

export const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  // Ошибка отрисовки страницы — свой экран на языке интерфейса, а не английский экран роутера.
  defaultErrorComponent: PageError,
  defaultNotFoundComponent: PageNotFound,
  // Другой объект на той же странице (/dossiers/A → /dossiers/B) — страница заново: иначе открытый редактор с текстом из A
  // остался бы на странице B и сохранился бы в B. Смена ?параметров страницу не пересоздаёт.
  defaultRemountDeps: ({ params }) => params,
  parseSearch: parseSearchWith(parseValue),
  stringifySearch: stringifySearchWith(JSON.stringify, parseValue),
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
