import { MAX_BATCH } from './limits.ts';
import Fastify, { LogController } from 'fastify';
import cookie from '@fastify/cookie';
import { fastifyTRPCPlugin, type FastifyTRPCPluginOptions } from '@trpc/server/adapters/fastify';
import { describeConfig } from '@ft/config';
import { appConfig, config } from './config.ts';
import { createDeps } from './deps.ts';
import { registerGeoFiles } from './geo-files.ts';
import { appRouter, type AppRouter } from './router.ts';
import { registerScanFiles } from './scan-files.ts';
import { registerUserFiles } from './user-files.ts';
import { registerVkPhotoFiles } from './vk-photo-files.ts';
import { registerMaintenance } from './maintenance.ts';
import { registerSameOriginGuard } from './same-origin.ts';
import { registerArchiveFiles } from './archive-files.ts';
import { closeHttp, shutdown } from './shutdown.ts';
import { drainArchives, initArchiveJobs } from './archive/jobs.ts';
import { initArchiveStore, stopArchiveStore } from './archive/store.ts';
import { registerWaczRoute } from './archive/player.ts';
import { stopDriveLinkAttach, sweepAttachTemp } from './archive/attach.ts';
import { stopWaczVerify } from './archive/verify.ts';
import { stopWaczPdf } from './archive/waczPdf.ts';
import { startPlayerServer } from './player-server.ts';
import { listSearchSteps } from './search/listSearch.ts';
import { listFillTask } from './search/listFill.ts';
import { pindexOnSite, pindexSteps, ratingOnSite } from './search/pindex.ts';
import { PINDEX_SEARCH_KIND, pindexSearchSteps } from './search/pindexSearch.ts';
import { pindexListOnSite, pindexListSteps } from './search/pindexList.ts';
import { stepTaskHandler } from './tasks/steps.ts';
import { startTasks, stopTasks } from './tasks/runner.ts';
import { startTrackingWatch, stopTrackingWatch } from './trackings/watch.ts';
import { startActivity, stopActivity } from './activity.ts';
import { makeCreateContext } from './trpc.ts';
import { registerWorkerApi } from './worker-api.ts';
import { registerWorkerDownloads } from './worker-downloads.ts';
import { startWorkerListener, type WorkerListener } from './worker-listener.ts';
import { appVersion, versionLine } from './version.ts';
import { alert, errorLine, finalAlert, startAlerter } from './alerting.ts';

const app = Fastify({
  bodyLimit: 15 * 1024 * 1024,
  logger: { level: 'info' },
  logController: new LogController({ disableRequestLogging: true }),
  routerOptions: { maxParamLength: 5000 },
  // За nginx/Cloudflare req.ip иначе был бы адресом прокси (лимит попыток пароля — на один адрес).
  trustProxy: appConfig.server.trustProxy,
});

app.log.info(`версия:    ${versionLine}`);
for (const line of describeConfig(appConfig)) app.log.info(line);
for (const w of appConfig.warnings) app.log.warn(`config: ${w}`);

// Алертинг — до подключения к базам: уже неудачный запуск должен быть сообщён.
startAlerter(appConfig.alerting, (m) => app.log.warn(m));

/** Процесс падает: запись в журнал, алерт (с ожиданием доставки) и выход. */
async function die(code: number, what: string, e: unknown): Promise<never> {
  app.log.fatal(e instanceof Error ? { err: e } : {}, `${what}: ${errorLine(e)}`);
  await finalAlert(`${what}: ${errorLine(e)}`);
  process.exit(code);
}
// Ошибка вне обработчиков запросов. Node после неё продолжать не должен — завершаемся, но сначала сообщаем.
process.on('uncaughtException', (e) => void die(1, 'Сервер остановлен: необработанное исключение', e));
process.on('unhandledRejection', (e) => void die(1, 'Сервер остановлен: необработанное отклонение промиса', e));

let deps: Awaited<ReturnType<typeof createDeps>>;
try {
  deps = await createDeps(appConfig, (m) => app.log.info(m));
} catch (e) {
  await die(2, 'Сервер не запустился', e);
  throw e; // недостижимо: die завершает процесс
}

await app.register(cookie, { secret: config.cookieSecret });
// До маршрутов: запросы с чужих страниц, в т.ч. с соседних поддоменов (плеер архивов), не доходят до обработчиков.
registerSameOriginGuard(app);
await app.register(fastifyTRPCPlugin, {
  prefix: '/trpc',
  trpcOptions: {
    router: appRouter,
    maxBatchSize: MAX_BATCH,
    createContext: makeCreateContext(deps),
    onError({ path, error }) {
      if (error.code !== 'INTERNAL_SERVER_ERROR') return;
      app.log.error({ path, err: error }, 'trpc error');
      // Имя процедуры приходит из адреса запроса: в ключ и текст — только похожее на имя, вход запроса не прикладывается.
      const proc = path && /^[\w.]{1,80}$/.test(path) ? path : '?';
      alert(`trpc:${proc}`, `Ошибка обработчика ${proc}: ${errorLine(error)}`);
    },
  } satisfies FastifyTRPCPluginOptions<AppRouter>['trpcOptions'],
});

// Ошибки остальных маршрутов (/scans, /geo): 5xx — наши, 4xx — запросы клиента.
app.addHook('onError', async (req, _reply, error) => {
  if ((error.statusCode ?? 500) < 500) return;
  const route = req.routeOptions?.url ?? '?';
  alert(`http:${route}`, `Ошибка маршрута ${route}: ${errorLine(error)}`);
});

// Поток событий для вкладок и объявление об остановке — как можно раньше прочих маршрутов: от них не зависит.
registerMaintenance(app, deps);
await registerGeoFiles(app, deps);
registerScanFiles(app, deps);
registerUserFiles(app, deps);
registerVkPhotoFiles(app, deps);
registerWorkerDownloads(app, deps);
initArchiveJobs(deps, appConfig.siteArchive);
await initArchiveStore(deps, appConfig.userStorage.storeDir, (m) => app.log.info(m));
void sweepAttachTemp();
registerArchiveFiles(app, deps);
// Плеер WACZ: на проде nginx поддомена проксирует сюда /wacz/; в разработке — свой сервер плеера (ниже).
if (deps.siteArchive && appConfig.siteArchive.playerUrl) registerWaczRoute(app, deps);
// Длительные задания: исполнитель подхватывает и незавершённые задания прошлого запуска.
startActivity(deps.activity, (m) => app.log.warn(m));
const listSearch = listSearchSteps(deps);
// pindex, pindex-search и pindex-list исполняют только воркеры; оставшиеся без воркера сервер сайта завершает, а
// pindex-list возвращает в очередь (search/pindex.ts, search/pindexSearch.ts, search/pindexList.ts).
const steps = [listSearch, pindexSteps(deps), pindexSearchSteps(deps), pindexListSteps(deps)];
startTasks(deps, [stepTaskHandler(listSearch), pindexOnSite, ratingOnSite(PINDEX_SEARCH_KIND), pindexListOnSite, listFillTask(deps)], (m) => app.log.info(m));
// Новое в «Отслеживаниях» — раз в полчаса, с уведомлением через бота-компаньона.
startTrackingWatch(deps, config.siteUrl, (m) => app.log.info(m));
// Те же задания для внешних воркеров ([config] workers): на публичном адресе (transport = https) или только на
// слушателе в туннеле WireGuard (transport = wireguard).
let workerListener: WorkerListener | undefined;
if (appConfig.workers.enabled && appConfig.workers.wg) workerListener = startWorkerListener(deps, steps, appConfig.workers.wg, app.log);
else registerWorkerApi(app, deps, steps);

// Штатная остановка (systemd, Ctrl+C): задания возвращаются в очередь и после запуска идут дальше сразу, а не по
// истечении аренды. Без обработчика процесс по сигналу завершился бы так же, только молча.
let player: Awaited<ReturnType<typeof startPlayerServer>> | undefined;
let exiting = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (exiting) return;
    exiting = true;
    app.log.info(`остановка по ${sig}`);
    void shutdown({
      http: () => Promise.all([closeHttp(app), player && closeHttp(player), workerListener?.close()]),
      tasks: () => Promise.all([stopTasks(), stopTrackingWatch()]),
      archives: drainArchives,
      activity: stopActivity,
      database: async () => { stopArchiveStore(); stopDriveLinkAttach(); stopWaczVerify(); stopWaczPdf(); await deps.close?.(); },
    }).then(() => process.exit(0), (err) => {
      app.log.error({ err }, 'Ошибка при остановке');
      process.exit(1);
    });
  });
}

app.get('/health', async () => ({ ok: true, ...appVersion }));

try {
  await app.listen({ port: config.port, host: config.host });
} catch (err) {
  if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    app.log.fatal(`Порт ${config.host}:${config.port} занят — видимо, сервер уже запущен в другом терминале. Остановите его или смените [server] port в config.ini.`);
    process.exit(1);
  }
  throw err;
}

// Разработка: плеер WACZ на своём порту (на проде его отдаёт nginx поддомена). Сайт в dev — Vite на localhost.
if (deps.siteArchive && appConfig.siteArchive.playerPort) {
  player = await startPlayerServer(deps, appConfig.siteArchive.playerPort, ['http://localhost:*', 'http://127.0.0.1:*'], (m) => app.log.info(m)).catch((e: Error) => {
    app.log.warn(`плеер WACZ не запущен: ${e.message}`);
    return undefined;
  });
}
