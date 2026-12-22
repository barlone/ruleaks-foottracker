import { assertPublic } from '../pages/outbound.ts';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  ARCHIVE_CHANNEL_NAME, ARCHIVE_FORMATS, ARCHIVE_TARGETS, WACZ_PDF_LAYOUTS, WORKER_PATH_MAX, parsePublicDriveLink, type ArchiveChannelView, type DriveStatusView, type WaczAttachView,
  type WaczMetaView, type WaczPdfView, type WaczVerifyView,
} from '@ft/shared';
import { can } from '../authz.ts';
import { appConfig } from '../config.ts';
import { takeConnectError } from '../archive-files.ts';
import {
  ArchiveRefused, archiveChannels, archiveFile, archiveJob, cancelArchive, dismissArchive, dossierArchives, resolveChannel, saveArchiveJob, startArchive,
} from '../archive/jobs.ts';
import { cancelDriveLinkAttach, driveLinkAttachJob, startDriveLinkAttach, startWorkerAttach } from '../archive/attach.ts';
import { WorkerFilesError, dropWorkerSaved, fileWorker } from '../worker-files.ts';
import { playerToken, playerUrl } from '../archive/player.ts';
import { missingCode, openRecordFile, workerGone, type RecordFile } from '../archive/recordFile.ts';
import { VerifyBusy, cancelWaczVerify, startWaczVerify, waczVerifyJob } from '../archive/verify.ts';
import { WaczPdfBusy, WaczPdfRunning, cancelWaczPdf, startWaczPdf, waczPdfJob, waczPdfRefusal } from '../archive/waczPdf.ts';
import { WaczRefused, rangeSource, readWaczMeta } from '../archive/wacz.ts';
import { DriveLinkError } from '../archive/driveLink.ts';
import { DriveError, type Deps } from '../ports.ts';
import { SaveFailed, driveIdsOf, saveErrorCode, storeIdsOf } from '../archive/save.ts';
import { dropStored, storeView } from '../archive/store.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';

// Архивы страниц ссылок досье ([config] site-archive): PDF и/или WACZ снимает служба RuLeaks.ArchiveBox,
// задание ведёт сервер (archive/jobs.ts), файлы скачиваются по /site-archive/<задание>/<формат> (archive-files.ts).
// Адрес берётся из самого элемента досье, а не из запроса: архивировать можно только ссылку досье, которое
// пользователь вправе править. Выключено — config → null, остальное — ARCHIVE_DISABLED.

const sa = appConfig.siteArchive;

/**
 * Сведения из WACZ по записи и sha256 её файла: файл неизменяем, повторное открытие окна не читает его заново. Ключ —
 * с id записи: у файла по ссылке Диска sha256 — из записи, а не посчитан при этом чтении, и сведения подменённого там
 * файла не должны достаться другой записи с тем же sha256. metaReading — идущие чтения: одинаковые запросы ждут одно.
 */
const metaCache = new Map<string, WaczMetaView>();
const metaReading = new Map<string, Promise<WaczMetaView>>();
const META_CACHE_MAX = 200;
const Id = z.string().min(1).max(64);

const ArchiveRef = z.object({ dossierId: Id, itemId: Id, archiveId: Id });

/** WACZ сохранённого архива ссылки для читателя досье; нет прав, записи или файла — NOT_FOUND. */
async function waczOf(deps: Deps, userId: string, input: z.infer<typeof ArchiveRef>): Promise<RecordFile> {
  const d = await deps.dossiers.get(input.dossierId);
  if (!d || !can(userId, 'read', d)) throw new TRPCError({ code: 'NOT_FOUND' });
  const item = d.items.find((i) => i.id === input.itemId);
  const record = item?.type === 'link' ? item.archives?.find((a) => a.id === input.archiveId) : undefined;
  if (!record) throw new TRPCError({ code: 'NOT_FOUND' });
  const file = await openRecordFile(deps, record, { dossierId: d.id, itemId: input.itemId }, 'wacz');
  if (typeof file === 'string') throw new TRPCError({ code: 'NOT_FOUND', message: missingCode(file) });
  return file;
}
/** Канал выхода службы (channels); не указан — канал службы по умолчанию. */
const Channel = z.string().regex(ARCHIVE_CHANNEL_NAME).optional();

/** Отказ заданий (занято, неизвестный канал) — ошибкой tRPC с кодом в message. */
const refused = (e: unknown): never => {
  if (e instanceof ArchiveRefused) {
    throw new TRPCError({ code: e.message === 'ARCHIVE_CHANNEL' ? 'BAD_REQUEST' : 'TOO_MANY_REQUESTS', message: e.message, cause: e });
  }
  throw e;
};

const enabled = <T>(fn: () => T): T => {
  if (!sa.enabled) throw new TRPCError({ code: 'NOT_FOUND', message: 'ARCHIVE_DISABLED' });
  return fn();
};

// Предварительный фильтр. DNS и каждый переход обязан проверять также сам исполнитель захвата.
export function checkCaptureUrl(url: string) {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) throw new Error();
    assertPublic(parsed);
  } catch {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_QUERY' });
  }
}

/** Свой воркер с папкой файлов и на связи — для «Куда сохранить» → «На компьютере с воркером». */
async function workerFor(deps: Deps, userId: string, workerId: string | undefined) {
  if (!workerId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'WORKER_NOT_FOUND' });
  try {
    return await fileWorker(deps, userId, workerId);
  } catch (e) {
    if (e instanceof WorkerFilesError) throw new TRPCError({ code: e.code === 'WORKER_NOT_FOUND' ? 'NOT_FOUND' : 'CONFLICT', message: e.code });
    throw e;
  }
}

export const siteArchiveRouter = router({
  /** null — службы нет (кнопок архивации не видно). */
  config: authedProcedure.query(({ ctx }) =>
    sa.enabled && ctx.deps.siteArchive
      ? { formats: [...ARCHIVE_FORMATS], demo: ctx.deps.siteArchive.demo, keepMin: sa.keepMs / 60_000, player: !!sa.playerUrl }
      : null,
  ),

  /**
   * Ссылка на просмотр WACZ в плеере (поддомен [site-archive] player-url): сохранённого архива ссылки — любому, кто
   * читает досье; файла задания, ещё лежащего в службе, — тому, кто его снял. Токен живёт player-link-min, права
   * проверяются заново на каждом запросе плеера (archive/player.ts).
   */
  playerLink: authedProcedure
    .input(z.union([z.object({ dossierId: Id, itemId: Id, archiveId: Id }), z.object({ jobId: Id })]))
    .mutation(({ ctx, input }) => enabled(async () => {
      if (!sa.playerUrl) throw new TRPCError({ code: 'NOT_FOUND', message: 'ARCHIVE_NO_PLAYER' });
      if ('jobId' in input) {
        const got = archiveFile(ctx.user.id, input.jobId, 'wacz');
        if (!got) throw new TRPCError({ code: 'NOT_FOUND', message: 'ARCHIVE_EXPIRED' });
        return { url: playerUrl(sa.playerUrl, playerToken(ctx.user.id, { k: 'j', j: input.jobId }, sa.playerLinkMs), got.job.url) };
      }
      const d = await ctx.deps.dossiers.get(input.dossierId);
      if (!d || !can(ctx.user.id, 'read', d)) throw new TRPCError({ code: 'NOT_FOUND' });
      const item = d.items.find((i) => i.id === input.itemId);
      const record = item?.type === 'link' ? item.archives?.find((a) => a.id === input.archiveId) : undefined;
      if (!item || item.type !== 'link' || !record?.files.some((f) => f.format === 'wacz')) throw new TRPCError({ code: 'NOT_FOUND' });
      const token = playerToken(ctx.user.id, { k: 's', d: d.id, i: item.id, a: record.id }, sa.playerLinkMs);
      return { url: playerUrl(sa.playerUrl, token, record.pageUrl ?? record.url ?? item.url) };
    })),

  /**
   * Каналы выхода службы — через какой выходной узел браузер службы откроет страницу (сайт видит адрес узла). []
   * — каналов нет (или служба не ответила): выбора нет, страница открывается с адреса сервера.
   */
  channels: authedProcedure.query(async ({ ctx }): Promise<ArchiveChannelView[]> => {
    if (!sa.enabled || !ctx.deps.siteArchive) return [];
    return archiveChannels().catch((e: unknown) => {
      console.warn(`site-archive: каналы выхода: ${(e as Error).message}`);
      return [];
    });
  }),

  start: activeProcedure
    .input(z.object({
      dossierId: Id, itemId: Id, formats: z.array(z.enum(ARCHIVE_FORMATS)).min(1).max(ARCHIVE_FORMATS.length), channel: Channel,
      /** Куда сохранить снятое; не указано — на Google Диск, если он подключён. */
      target: z.enum(ARCHIVE_TARGETS).optional(),
      /** target = worker: свой воркер с папкой файлов. */
      workerId: Id.optional(),
    }))
    .mutation(({ ctx, input }) => enabled(async () => {
      const d = await ctx.deps.dossiers.get(input.dossierId);
      if (!d || !can(ctx.user.id, 'read', d)) throw new TRPCError({ code: 'NOT_FOUND' });
      if (!can(ctx.user.id, 'edit', d)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
      const item = d.items.find((i) => i.id === input.itemId);
      if (!item || item.type !== 'link' || !/^https?:\/\//i.test(item.url)) throw new TRPCError({ code: 'NOT_FOUND' });
      checkCaptureUrl(item.url);
      // Отказ хранилища виден сразу, а не после захвата; поместится ли архив в квоту, станет ясно по его размеру.
      if (input.target === 'server') {
        const st = await storeView(ctx.deps, ctx.user.id);
        if (st.state !== 'ok') throw new TRPCError({ code: 'FORBIDDEN', message: st.state === 'off' ? 'STORE_OFF' : 'STORE_DENIED' });
      }
      // Воркер должен быть своим, с папкой и на связи уже сейчас; место он проверит при записи.
      if (input.target === 'worker') await workerFor(ctx.deps, ctx.user.id, input.workerId);
      try {
        const channel = await resolveChannel(input.channel);
        return startArchive(ctx.user.id, {
          dossierId: d.id, itemId: item.id, url: item.url, formats: input.formats, channel, target: input.target,
          workerId: input.target === 'worker' ? input.workerId : null,
        });
      } catch (e) {
        return refused(e);
      }
    })),

  /**
   * «Открыть с сервера»: страницу снимает служба (с адреса выходного узла канала или сервера — для сайтов, которые
   * не открываются у пользователя без VPN), WACZ сразу открывается в плеере. Досье не меняется, поэтому хватает права чтения;
   * адрес — из элемента досье, как у start. Без плеера смотреть нечем — ARCHIVE_NO_PLAYER.
   */
  preview: activeProcedure
    .input(z.object({ dossierId: Id, itemId: Id, channel: Channel }))
    .mutation(({ ctx, input }) => enabled(async () => {
      if (!sa.playerUrl) throw new TRPCError({ code: 'NOT_FOUND', message: 'ARCHIVE_NO_PLAYER' });
      const d = await ctx.deps.dossiers.get(input.dossierId);
      if (!d || !can(ctx.user.id, 'read', d)) throw new TRPCError({ code: 'NOT_FOUND' });
      const item = d.items.find((i) => i.id === input.itemId);
      if (!item || item.type !== 'link' || !/^https?:\/\//i.test(item.url)) throw new TRPCError({ code: 'NOT_FOUND' });
      checkCaptureUrl(item.url);
      try {
        const channel = await resolveChannel(input.channel);
        return startArchive(ctx.user.id, { dossierId: d.id, itemId: item.id, url: item.url, formats: ['wacz'], preview: true, channel });
      } catch (e) {
        return refused(e);
      }
    })),

  job: authedProcedure.input(z.object({ id: Id })).query(({ ctx, input }) => {
    const j = archiveJob(ctx.user.id, input.id);
    if (!j) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    return j;
  }),

  /** Задания пользователя по досье (свои; у других редакторов — свои). */
  list: authedProcedure.input(z.object({ dossierId: Id })).query(({ ctx, input }) => (sa.enabled ? dossierArchives(ctx.user.id, input.dossierId) : [])),

  cancel: authedProcedure.input(z.object({ id: Id })).mutation(({ ctx, input }) => cancelArchive(ctx.user.id, input.id)),

  dismiss: authedProcedure.input(z.object({ id: Id })).mutation(({ ctx, input }) => dismissArchive(ctx.user.id, input.id)),

  /** Подключён ли Google Диск пользователя; lastError — чем закончилась последняя попытка подключения (один раз). */
  drive: authedProcedure.query(async ({ ctx }): Promise<(DriveStatusView & { lastError: string | null }) | null> => {
    const drive = ctx.deps.drive;
    if (!sa.enabled || !drive) return null;
    const st = await drive.status(ctx.user.id);
    return { connected: !!st, email: st?.email ?? null, demo: drive.demo, folderName: drive.folderName, lastError: takeConnectError(ctx.user.id) };
  }),

  /** Отключить Диск: доступ отзывается у Google, файлы на Диске остаются, но открыть архивы в досье станет нельзя. */
  disconnectDrive: authedProcedure.mutation(async ({ ctx }) => {
    await ctx.deps.drive?.disconnect(ctx.user.id);
    return true;
  }),

  /**
   * Сохранить готовое задание из окна итога — на Диск, в хранилище сервера или в папку своего воркера (сразу не
   * сохранялось или не удалось).
   */
  save: activeProcedure.input(z.object({ id: Id, target: z.enum(['drive', 'server', 'worker']), workerId: Id.optional() })).mutation(({ ctx, input }) => enabled(async () => {
    if (input.target === 'worker') await workerFor(ctx.deps, ctx.user.id, input.workerId);
    try {
      return saveArchiveJob(ctx.user.id, input.id, input.target, input.workerId ?? null);
    } catch (e) {
      if (e instanceof ArchiveRefused) throw new TRPCError({ code: e.message === 'NOT_FOUND' ? 'NOT_FOUND' : 'CONFLICT', message: e.message, cause: e });
      throw e;
    }
  })),

  /**
   * Убрать сохранённый архив из ссылки. Файлы на Диске удаляются (в корзину), только если убирает их владелец —
   * чужой Диск редактор досье не трогает. Файлы в хранилище сервера удаляются всегда: без записи в досье они только
   * занимали бы квоту того, кто снял архив.
   */
  /**
   * Подключить к ссылке готовый WACZ по ссылке Google Диска, открытой «всем, у кого есть ссылка» (archive/attach.ts):
   * файл скачивается фоном для проверки и sha256, сам остаётся на том Диске. Ответ — состояние; дальше attachJob.
   * Загрузка с компьютера — не здесь, а POST /user-files/wacz/… (user-files.ts).
   */
  attachDriveLink: activeProcedure
    .input(z.object({ dossierId: Id, itemId: Id, link: z.string().min(1).max(2048) }))
    .mutation(({ ctx, input }) => enabled(async (): Promise<WaczAttachView> => {
      const ref = parsePublicDriveLink(input.link);
      if (!ref) throw new TRPCError({ code: 'BAD_REQUEST', message: 'DRIVE_LINK_BAD' });
      try {
        return await startDriveLinkAttach(ctx.deps, ctx.user.id, input, ref);
      } catch (e) {
        if (!(e instanceof SaveFailed)) throw e;
        const code = e.message === 'WACZ_ATTACH_BUSY' ? 'TOO_MANY_REQUESTS' : e.message === 'NO_RIGHTS' ? 'FORBIDDEN' : 'NOT_FOUND';
        throw new TRPCError({ code, message: e.message });
      }
    })),

  /**
   * Подключить готовый WACZ из папки своего воркера (worker-files.ts): сервер проверяет файл на месте, кусками через
   * туннель, и пишет ссылку на него — файл остаётся у пользователя. Фоном, как ссылка Диска; дальше attachJob.
   */
  attachWorkerFile: activeProcedure
    .input(z.object({ dossierId: Id, itemId: Id, workerId: Id, path: z.string().min(1).max(WORKER_PATH_MAX) }))
    .mutation(({ ctx, input }) => enabled(async (): Promise<WaczAttachView> => {
      try {
        return await startWorkerAttach(ctx.deps, ctx.user.id, input, { workerId: input.workerId, path: input.path });
      } catch (e) {
        if (e instanceof WorkerFilesError) {
          throw new TRPCError({ code: e.code === 'WORKER_PATH_BAD' ? 'BAD_REQUEST' : e.code === 'WORKER_OFFLINE' ? 'PRECONDITION_FAILED' : 'NOT_FOUND', message: e.code });
        }
        if (!(e instanceof SaveFailed)) throw e;
        const code = e.message === 'WACZ_ATTACH_BUSY' ? 'TOO_MANY_REQUESTS' : e.message === 'NO_RIGHTS' ? 'FORBIDDEN' : 'NOT_FOUND';
        throw new TRPCError({ code, message: e.message });
      }
    })),

  attachJob: authedProcedure
    .input(z.object({ id: Id }))
    .query(({ ctx, input }) => enabled(() => driveLinkAttachJob(ctx.user.id, input.id))),

  attachCancel: authedProcedure
    .input(z.object({ id: Id }))
    .mutation(({ ctx, input }) => enabled(() => {
      cancelDriveLinkAttach(ctx.user.id, input.id);
      return true;
    })),

  /**
   * Сведения из WACZ сохранённого архива ссылки (datapackage.json, подпись, список страниц) — любому, кто читает
   * досье. Файл читается кусками с Range (archive/wacz.ts), откуда бы он ни хранился.
   */
  waczMeta: authedProcedure
    .input(ArchiveRef)
    .query(({ ctx, input }) => enabled(async (): Promise<WaczMetaView> => {
      const file = await waczOf(ctx.deps, ctx.user.id, input);
      const key = `${input.archiveId}:${file.sha256}`;
      const cached = metaCache.get(key);
      if (cached) return cached;
      try {
        let reading = metaReading.get(key);
        if (!reading) {
          reading = readWaczMeta(rangeSource(file.size, (r) => file.open(r))).finally(() => metaReading.delete(key));
          metaReading.set(key, reading);
        }
        const meta = await reading;
        if (metaCache.size >= META_CACHE_MAX) metaCache.delete(metaCache.keys().next().value!);
        metaCache.set(key, meta);
        return meta;
      } catch (e) {
        if (e instanceof WaczRefused) throw new TRPCError({ code: 'UNPROCESSABLE_CONTENT', message: 'WACZ_NOT_WACZ', cause: e });
        if (e instanceof DriveLinkError) {
          throw new TRPCError({ code: e.code === 'FAILED' ? 'BAD_GATEWAY' : 'NOT_FOUND', message: e.message, cause: e });
        }
        if (e instanceof DriveError) throw new TRPCError({ code: 'NOT_FOUND', message: 'ARCHIVE_FILE_GONE', cause: e });
        // Воркер ушёл со связи или файл в его папке сменили, пока шло чтение, — обычное дело, а не ошибка сервера.
        if (e instanceof WorkerFilesError) throw new TRPCError({ code: workerGone(e.code) ? 'NOT_FOUND' : 'BAD_GATEWAY', message: e.code, cause: e });
        throw e;
      }
    })),

  /**
   * Проверка sha256 файлов WACZ (resources из datapackage.json) — любому, кто читает досье. Архив читается целиком,
   * поэтому фоном (archive/verify.ts): ответ — состояние, дальше waczVerifyJob.
   */
  waczVerify: authedProcedure
    .input(ArchiveRef)
    .mutation(({ ctx, input }) => enabled(async (): Promise<WaczVerifyView> => {
      const file = await waczOf(ctx.deps, ctx.user.id, input);
      try {
        return startWaczVerify(ctx.user.id, input.archiveId, file);
      } catch (e) {
        if (e instanceof VerifyBusy) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: e.message });
        throw e;
      }
    })),

  waczVerifyJob: authedProcedure
    .input(z.object({ id: Id }))
    .query(({ ctx, input }) => enabled(() => waczVerifyJob(ctx.user.id, input.id))),

  waczVerifyCancel: authedProcedure
    .input(z.object({ id: Id }))
    .mutation(({ ctx, input }) => enabled(() => {
      cancelWaczVerify(ctx.user.id, input.id);
      return true;
    })),

  /**
   * PDF главной страницы WACZ сохранённого архива (archive/waczPdf.ts): служба печатает, сайт добавляет PDF в ту же
   * запись. Только редакторам и только записи с WACZ без PDF. Фоном: ответ — состояние, дальше waczPdfJob.
   */
  waczPdf: activeProcedure
    .input(ArchiveRef.extend({ layout: z.enum(WACZ_PDF_LAYOUTS) }))
    .mutation(({ ctx, input }) => enabled(async (): Promise<WaczPdfView> => {
      if (!ctx.deps.siteArchive) throw new TRPCError({ code: 'NOT_FOUND', message: 'ARCHIVE_DISABLED' });
      const d = await ctx.deps.dossiers.get(input.dossierId);
      if (!d || !can(ctx.user.id, 'read', d)) throw new TRPCError({ code: 'NOT_FOUND' });
      if (!can(ctx.user.id, 'edit', d)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
      const item = d.items.find((i) => i.id === input.itemId);
      const record = item?.type === 'link' ? item.archives?.find((a) => a.id === input.archiveId) : undefined;
      if (!record) throw new TRPCError({ code: 'NOT_FOUND' });
      if (record.files.some((f) => f.format === 'pdf')) throw new TRPCError({ code: 'CONFLICT', message: 'WACZ_PDF_EXISTS' });
      const wacz = await openRecordFile(ctx.deps, record, { dossierId: d.id, itemId: input.itemId }, 'wacz');
      if (typeof wacz === 'string') throw new TRPCError({ code: 'NOT_FOUND', message: missingCode(wacz) });
      const nowhere = await waczPdfRefusal(ctx.deps, ctx.user.id, record);
      if (nowhere) throw new TRPCError({ code: 'CONFLICT', message: saveErrorCode(nowhere, 'server') });
      try {
        return startWaczPdf(ctx.deps, { userId: ctx.user.id, dossierId: d.id, itemId: input.itemId, archiveId: record.id, layout: input.layout });
      } catch (e) {
        if (e instanceof WaczPdfBusy) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: e.message });
        if (e instanceof WaczPdfRunning) throw new TRPCError({ code: 'CONFLICT', message: e.message });
        throw e;
      }
    })),

  waczPdfJob: authedProcedure
    .input(z.object({ id: Id }))
    .query(({ ctx, input }) => enabled(() => waczPdfJob(ctx.user.id, input.id))),

  waczPdfCancel: authedProcedure
    .input(z.object({ id: Id }))
    .mutation(({ ctx, input }) => enabled(() => {
      cancelWaczPdf(ctx.user.id, input.id);
      return true;
    })),

  removeSaved: activeProcedure
    .input(z.object({ dossierId: Id, itemId: Id, archiveId: Id }))
    .mutation(({ ctx, input }) => enabled(async () => {
      const record = await ctx.deps.atomic({ kind: 'item', id: input.dossierId }, async (tx) => {
        const d = await tx.dossiers.get(input.dossierId);
        if (!d || !can(ctx.user.id, 'read', d)) throw new TRPCError({ code: 'NOT_FOUND' });
        if (!can(ctx.user.id, 'edit', d)) throw new TRPCError({ code: 'FORBIDDEN', message: 'NO_RIGHTS' });
        const item = d.items.find((i) => i.id === input.itemId);
        const record = item?.type === 'link' ? item.archives?.find((a) => a.id === input.archiveId) : undefined;
        if (!item || item.type !== 'link' || !record) throw new TRPCError({ code: 'NOT_FOUND' });
        await tx.dossiers.updateItem(d.id, { ...item, archives: item.archives!.filter((a) => a.id !== record.id) });
        return record;
      });
      const stored = storeIdsOf(record);
      await dropStored(ctx.deps, stored);
      // Файлы, сохранённые сайтом в папку воркера, без записи не нужны никому — удаляются (воркер не на связи — сверка).
      await dropWorkerSaved(ctx.deps, [record]);
      const onDrive = driveIdsOf(record);
      const trashed = onDrive.length > 0 && record.by === ctx.user.id && !!ctx.deps.drive;
      if (trashed) await ctx.deps.drive!.trash(record.by, onDrive);
      return { trashed, stored: stored.length > 0 };
    })),
});
