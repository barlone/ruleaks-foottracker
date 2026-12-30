import { openClient } from '@ft/db/pg';
import { localInstance, projectInstance } from './instance.ts';
import { TransientSearches } from './adapters/postgres/transient-searches.ts';
import { PgUploads } from './adapters/postgres/uploads.ts';
import { PgWorkerPairings, WorkerPairings } from './adapters/worker-pairings.ts';
import { localGuard, pgGuard, standaloneGuard, standalonePath } from './auth-guard.ts';
import type { AppConfig } from '@ft/config';
import { tx, type Db } from './adapters/postgres/db.ts';
import { memoryAtomic } from './adapters/memory/atomic.ts';
import { alert, finalAlert } from './alerting.ts';
import type { Deps, UserAccessRepo, WriteScope } from './ports.ts';
import { MemoryBotBridge } from './adapters/memory/bot.ts';
import { MemoryGateway } from './adapters/memory/gateway.ts';
import {
  MemoryDossiers, MemoryInvestigations, MemoryRelations, MemorySearches, MemorySessions, MemoryTags, MemoryUsers,
} from './adapters/memory/store.ts';
import { MemoryLists } from './adapters/memory/lists.ts';
import { InternalBridge } from './adapters/internal.ts';
import { PgUserAccess } from './adapters/postgres/access.ts';
import { SoloBridge, soloApiToken } from './adapters/solo.ts';
import { HttpGateway } from './adapters/http/gateway.ts';
import { HttpPhotoStore, HttpScanStore } from './adapters/http/scanstore.ts';
import { HttpSiteArchiver } from './adapters/http/archivebox.ts';
import { DemoSiteArchiver } from './adapters/memory/archiver.ts';
import { HttpDriveStorage } from './adapters/http/drive.ts';
import { DemoDriveStorage, MemoryDriveAccounts } from './adapters/memory/drive.ts';
import { PgDriveAccounts } from './adapters/postgres/drive.ts';
import { DRIVE_CALLBACK_PATH } from './archive/paths.ts';
import { openPool } from './adapters/pg.ts';
import { migrationStatus } from '@ft/db/status';
import { PgUsers, PgSessions } from './adapters/postgres/users.ts';
import { PgSearches } from './adapters/postgres/searches.ts';
import { PgDossiers } from './adapters/postgres/dossiers.ts';
import { PgInvestigations } from './adapters/postgres/investigations.ts';
import { PgTags } from './adapters/postgres/tags.ts';
import { PgRelations } from './adapters/postgres/relations.ts';
import { PgLists } from './adapters/postgres/lists.ts';
import { PgTasks } from './adapters/postgres/tasks.ts';
import { MemoryTasks } from './adapters/memory/tasks.ts';
import { PgWorkers } from './adapters/postgres/workers.ts';
import { MemoryWorkers } from './adapters/memory/workers.ts';
import { PgVkTokens } from './adapters/postgres/vkTokens.ts';
import { MemoryVkTokens } from './adapters/memory/vkTokens.ts';
import { PgArchiveStore } from './adapters/postgres/archiveStore.ts';
import { MemoryArchiveStore } from './adapters/memory/archiveStore.ts';
import { PgFunstatTokens } from './adapters/postgres/funstatTokens.ts';
import { MemoryFunstatTokens } from './adapters/memory/funstatTokens.ts';
import { PgGuests } from './adapters/postgres/guests.ts';
import { MemoryGuests } from './adapters/memory/guests.ts';
import { VkPool } from './vk/pool.ts';
import { FunstatPool } from './funstat/pool.ts';
import { PgActivity } from './adapters/postgres/activity.ts';
import { PgNotifier } from './adapters/postgres/notifications.ts';
import { LogNotifier } from './adapters/memory/notifier.ts';

// Сборка зависимостей по флагам enabled в config.ini. Каждый источник включается отдельно:
//   [config]     auth = none | password-sha256 → SoloBridge: один пользователь, без бота и проверки доступа,
//                токен API из [api] token;
//                auth = internal → InternalBridge: доступ и токен API из users / tokens базы сайта ([project-db]);
//                без [project-db] — имитация с демо-учётками (MemoryBotBridge);
//   [api]        enabled → HttpGateway (реальный поиск), иначе имитация шлюза с вымышленными данными;
//   [scanstore-api] enabled → HttpScanStore (картинки сканов документов из результатов поиска), иначе сканов нет;
//   [photostore-api] enabled → HttpPhotoStore (фотографии людей оттуда же), иначе фотографий нет;
//   [config]     site-archive → HttpSiteArchiver (служба RuLeaks.ArchiveBox; без [site-archive] api-key —
//                DemoSiteArchiver), иначе архивов страниц нет;
//   [project-db] enabled → PostgreSQL: пользователи, сессии, история поиска, досье, расследования, списки,
//                         очередь длительных заданий (tasks — переживают перезапуск сервера),
//                         уведомления через бота (bot_notifications, только auth = internal);
//                         иначе — память с демо-данными (сбрасывается при перезапуске).
export async function createDeps(cfg: AppConfig, log: (msg: string) => void): Promise<Deps> {
  const project = cfg.projectDb.enabled ? await openProjectStore(cfg, log) : null;
  const store = project?.store ?? standaloneStore(cfg, log);

  if (cfg.auth.mode !== 'internal') {
    const { tgId, displayName } = cfg.auth.user;
    const { id } = await store.users.upsertByTgId({ tgId, displayName });
    return { bot: new SoloBridge(soloApiToken(cfg.api)), notifier: null, soloUserId: id, gateway: gateway(cfg), scans: scans(cfg), photos: photos(cfg), siteArchive: siteArchive(cfg), drive: drive(cfg, store), vk: new VkPool(store.vkTokens, cfg.vk, log), funstat: new FunstatPool(store.funstatTokens, cfg.funstat, log), ...store };
  }

  const devLogin = cfg.server.devLogin && cfg.server.loopback;
  const bot: Deps['bot'] = project ? new InternalBridge(project.userAccess, { devLogin }) : new MemoryBotBridge({ devLogin });
  // Уведомления через бота-компаньона — очередь bot_notifications в базе сайта; без неё — только в журнал.
  const notifier: Deps['notifier'] = project ? project.notifier : new LogNotifier(log);

  return { bot, notifier, soloUserId: null, gateway: gateway(cfg), scans: scans(cfg), photos: photos(cfg), siteArchive: siteArchive(cfg), drive: drive(cfg, store), vk: new VkPool(store.vkTokens, cfg.vk, log), funstat: new FunstatPool(store.funstatTokens, cfg.funstat, log), ...store };
}

const gateway = (cfg: AppConfig) => (cfg.api.enabled ? new HttpGateway(cfg.api) : new MemoryGateway());
const scans = (cfg: AppConfig) => (cfg.scanstore.enabled ? new HttpScanStore(cfg.scanstore) : null);
const photos = (cfg: AppConfig) => (cfg.photostore.enabled ? new HttpPhotoStore(cfg.photostore) : null);
// [config] site-archive: служба RuLeaks.ArchiveBox; без api-key — имитация с вымышленными файлами.
const siteArchive = (cfg: AppConfig) =>
  !cfg.siteArchive.enabled ? null : cfg.siteArchive.apiKey ? new HttpSiteArchiver(cfg.siteArchive) : new DemoSiteArchiver();

// Google Диск для архивов — вместе со службой архивации; без [google-drive] client-id — имитация в памяти.
const drive = (cfg: AppConfig, store: Store) =>
  !cfg.siteArchive.enabled ? null
    : cfg.drive.clientId ? new HttpDriveStorage(cfg.drive, store.driveAccounts) : new DemoDriveStorage(store.driveAccounts, cfg.drive.folderName, DRIVE_CALLBACK_PATH);

type Store = Pick<Deps, 'transientSearches' | 'uploads' | 'pairings' | 'authGuard' | 'close' | 'atomic' | 'users' | 'sessions' | 'searches' | 'dossiers' | 'investigations' | 'tags' | 'relations' | 'driveAccounts' | 'archiveStore' | 'lists' | 'tasks' | 'workers' | 'activity' | 'vkTokens' | 'funstatTokens' | 'guests'>;

/** notifier — куда задания в памяти шлют уведомление об итоге (в базе оно пишется вместе с итогом). */
export function memoryStore(notifier: Deps['notifier'], authGuard = localGuard()): Store {
  const tags = new MemoryTags();
  const users = new MemoryUsers();
  return {
    pairings: new WorkerPairings(), authGuard, close: async () => authGuard.close?.(),
    atomic: memoryAtomic,
    tags,
    relations: new MemoryRelations(),
    users,
    archiveStore: new MemoryArchiveStore(users),
    sessions: new MemorySessions(),
    searches: new MemorySearches(),
    dossiers: new MemoryDossiers(tags),
    investigations: new MemoryInvestigations(tags),
    driveAccounts: new MemoryDriveAccounts(),
    lists: new MemoryLists(tags),
    tasks: new MemoryTasks(notifier),
    workers: new MemoryWorkers(),
    activity: null,
    vkTokens: new MemoryVkTokens(),
    funstatTokens: new MemoryFunstatTokens(),
    guests: new MemoryGuests(),
  };
}

function standaloneStore(cfg: AppConfig, log: (msg: string) => void): Store {
  const release = localInstance(standalonePath(cfg.file) + '.instance');
  try {
    const store = memoryStore(cfg.auth.mode === 'internal' ? new LogNotifier(log) : null, standaloneGuard(cfg.file));
    const close = store.close;
    store.close = async () => { try { await close?.(); } finally { release(); } };
    return store;
  } catch (err) {
    release();
    throw err;
  }
}

async function openProjectStore(cfg: AppConfig, log: (msg: string) => void): Promise<{ store: Store; userAccess: UserAccessRepo; notifier: PgNotifier }> {
  const d = cfg.projectDb;
  const { pool, tls } = await openPool(d, { readOnly: false }).catch((e: Error) => {
    throw new Error(`[project-db] не удалось подключиться к ${d.user}@${d.host}:${d.port}/${d.database}: ${e.message}`);
  });
  pool.on('error', (e) => {
    log(`[project-db] ошибка соединения: ${e.message}`);
    alert('db:project', `БД сайта: ошибка соединения: ${e.message}`);
  });
  // Схема должна соответствовать коду: все миграции из packages/db/migrations применены.
  const st = await migrationStatus(pool);
  if (st.pending.length) {
    await pool.end();
    throw new Error(`[project-db] не применены миграции: ${st.pending.join(', ')} — npm run db -- up (или вручную, см. packages/db/README.md)`);
  }
  log(`[project-db] подключено${tls ? ' (TLS)' : ' (без TLS)'}, миграций: ${st.applied.size}`);
  const transientSearches = new TransientSearches(pool);
  const sweep = async () => {
    await pool.query('DELETE FROM worker_pairings WHERE expires_at <= now()');
    await pool.query('DELETE FROM import_uploads WHERE expires_at <= now()');
    await transientSearches.sweep();
  };
  let release: (() => Promise<void>) | undefined;
  try {
    const { client } = await openClient(d, 'foottracker-instance');
    release = await projectInstance(client, () => {
      const what = 'Сервер остановлен: потеряна связь с БД сайта, а с ней — блокировка экземпляра';
      log(`[project-db] ${what}`);
      void finalAlert(what).finally(() => process.exit(1));
    });
    await transientSearches.recover();
    await sweep();
  } catch (err) {
    await release?.();
    await pool.end();
    throw err;
  }
  const timer = setInterval(() => void sweep().catch(e => log('Ошибка очистки временных данных: ' + e.message)), 60_000).unref();
  const store: Store = {
    transientSearches, uploads: new PgUploads(pool), pairings: new PgWorkerPairings(pool), authGuard: pgGuard(pool),
    close: async () => {
      clearInterval(timer);
      try { await pool.end(); } finally { await release(); }
    },
    atomic: pgAtomic(pool),
    users: new PgUsers(pool),
    sessions: new PgSessions(pool),
    searches: new PgSearches(pool),
    dossiers: new PgDossiers(pool),
    investigations: new PgInvestigations(pool),
    tags: new PgTags(pool),
    relations: new PgRelations(pool),
    driveAccounts: new PgDriveAccounts(pool),
    archiveStore: new PgArchiveStore(pool),
    lists: new PgLists(pool),
    tasks: new PgTasks(pool),
    workers: new PgWorkers(pool),
    activity: new PgActivity(pool),
    vkTokens: new PgVkTokens(pool),
    funstatTokens: new PgFunstatTokens(pool),
    guests: new PgGuests(pool),
  };
  return { store, userAccess: new PgUserAccess(pool), notifier: new PgNotifier(pool) };
}

/** Блокировки в одном порядке. Повторное чтение и запись используют тот же клиент. */
export function pgAtomic(pool: Db): Deps['atomic'] {
  return function <T>(this: Deps, scope: WriteScope, work: (d: Deps) => Promise<T>) {
    return tx(pool, async (c) => {
      const d = { ...this };
      if (scope.kind === 'lists' || scope.kind === 'search') {
        if (scope.kind === 'lists') {
          await c.query('SELECT id FROM lists WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [scope.ids]);
          d.lists = new PgLists(c);
        } else d.searches = new PgSearches(c);
        d.tasks = new PgTasks(c);
        d.users = new PgUsers(c);
        if (!d.soloUserId) {
          await c.query('SELECT id FROM users WHERE id = $1 FOR SHARE', [scope.userId]);
          await c.query('SELECT row_id FROM tokens WHERE row_id = (SELECT token_id FROM users WHERE id = $1) FOR SHARE', [scope.userId]);
          d.bot = new InternalBridge(new PgUserAccess(c), { devLogin: false });
        }
      } else {
        d.dossiers = new PgDossiers(c);
        d.archiveStore = new PgArchiveStore(c);
        if (scope.kind === 'item') {
          await c.query('SELECT id FROM dossiers WHERE id = $1 FOR UPDATE', [scope.id]);
        } else {
          // NO KEY: внешние ключи параллельных записей ссылаются на этого пользователя и импорта не ждут.
          await c.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [scope.ownerId]);
          await c.query('SELECT id FROM dossiers WHERE owner_id = $1 AND uid = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [scope.ownerId, scope.dossiers]);
          await c.query('SELECT id FROM investigations WHERE owner_id = $1 AND uid = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [scope.ownerId, scope.investigations]);
          d.uploads = new PgUploads(c);
          d.investigations = new PgInvestigations(c);
          d.tags = new PgTags(c);
          d.searches = new PgSearches(c);
          d.relations = new PgRelations(c);
        }
      }
      return work(d);
    });
  };
}
