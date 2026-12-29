import { resolveRecipient } from './notify/share.ts';
import { router } from './trpc.ts';
import { authRouter } from './routers/auth.ts';
import { searchRouter } from './routers/search.ts';
import { dossiersRouter } from './routers/dossiers.ts';
import { investigationsRouter } from './routers/investigations.ts';
import { tagsRouter } from './routers/tags.ts';
import { relationsRouter } from './routers/relations.ts';
import { importsRouter } from './routers/imports.ts';
import { geoRouter } from './routers/geo.ts';
import { vkRouter } from './routers/vk.ts';
import { funstatRouter } from './routers/funstat.ts';
import { trackingsRouter } from './routers/trackings.ts';
import { scansRouter } from './routers/scans.ts';
import { pagesRouter } from './routers/pages.ts';
import { googleRouter } from './routers/google.ts';
import { emailRouter } from './routers/email.ts';
import { settingsRouter } from './routers/settings.ts';
import { siteArchiveRouter } from './routers/siteArchive.ts';
import { userStorageRouter } from './routers/userStorage.ts';
import { listsRouter } from './routers/lists.ts';
import { listSearchRouter } from './routers/listSearch.ts';
import { listFillRouter } from './routers/listFill.ts';
import { pindexRouter } from './routers/pindex.ts';
import { workersRouter } from './routers/workers.ts';
import { guestRouter, guestsRouter } from './routers/guests.ts';
import { publicLinkRouter } from './routers/publicLink.ts';
import { adminRouter } from './routers/admin.ts';

export const appRouter = router({
  auth: authRouter,
  resolveRecipient,
  settings: settingsRouter,
  search: searchRouter,
  dossiers: dossiersRouter,
  investigations: investigationsRouter,
  tags: tagsRouter,
  relations: relationsRouter,
  imports: importsRouter,
  geo: geoRouter,
  vk: vkRouter,
  funstat: funstatRouter,
  trackings: trackingsRouter,
  scans: scansRouter,
  pages: pagesRouter,
  google: googleRouter,
  email: emailRouter,
  siteArchive: siteArchiveRouter,
  userStorage: userStorageRouter,
  lists: listsRouter,
  listSearch: listSearchRouter,
  listFill: listFillRouter,
  pindex: pindexRouter,
  workers: workersRouter,
  admin: adminRouter,
  publicLink: publicLinkRouter,
  guests: guestsRouter,
  guest: guestRouter,
});

/** Тип импортирует фронтенд (только тип — код сервера в бандл не попадает). */
export type AppRouter = typeof appRouter;
