import type { ArchiveStoreView } from '@ft/shared';
import { storeView } from '../archive/store.ts';
import { authedProcedure, router } from '../trpc.ts';

/**
 * Хранилище файлов пользователя на сервере ([userstorage] store-dir): архивы страниц и медиафайлы досье больше
 * лимита встраивания. status — настроено ли оно, разрешено ли пользователю (квота) и сколько занято.
 */
export const userStorageRouter = router({
  status: authedProcedure.query(({ ctx }): Promise<ArchiveStoreView> => storeView(ctx.deps, ctx.user.id)),
});
