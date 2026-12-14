import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { GOOGLE_MODE_IDS, GOOGLE_QUERY_MAX, googleQueryProblem, normalizeGoogleQuery } from '@ft/shared';
import { appConfig } from '../config.ts';
import { googleSession } from '../google/account.ts';
import { GhuntHunter, type GoogleHunter } from '../google/hunter.ts';
import { cancelJob, getJob, GoogleBusy, recentJobs, startJob } from '../google/jobs.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';

// «Поиск по Google» — перенос GHunt (apps/server/src/google). Запросы к Google делает сервер; виды со служебным
// аккаунтом ([google-search] master-token) — от его имени, без токена они отвечают имитацией (google/demo.ts),
// а Wi-Fi BSSID и Digital Asset Links ходят в открытые API и работают всегда. Прогресс хранится в памяти
// (google/jobs.ts), браузер его опрашивает. Раздел выключается флагом [config] google-search: config → null,
// остальное — GOOGLE_DISABLED. Поиск аккаунта по адресу (ghunt email) — в «Поиске по Email» (routers/email.ts).

const google = appConfig.google;
const log = (msg: string) => console.log(msg);

const hunter: GoogleHunter | null = google.enabled
  ? new GhuntHunter(googleSession(), { reverseGeocodeUrl: google.reverseGeocodeUrl, log })
  : null;

const JobId = z.string().min(1).max(64);
const Start = z.object({ mode: z.enum(GOOGLE_MODE_IDS), query: z.string().trim().min(1).max(GOOGLE_QUERY_MAX) })
  .refine((v) => !googleQueryProblem(v.mode, v.query), 'BAD_QUERY');

const enabledProcedure = activeProcedure.use(({ next }) => {
  if (!hunter) throw new TRPCError({ code: 'NOT_FOUND', message: 'GOOGLE_DISABLED' });
  return next();
});

export const googleRouter = router({
  /** null — раздел выключен. demoModes — виды, отвечающие вымышленными данными (нет мастер-токена). */
  config: authedProcedure.query(() => (hunter ? { demoModes: [...hunter.demoModes], timeoutSec: google.timeoutMs / 1000, reverseGeocode: !!google.reverseGeocodeUrl } : null)),

  start: enabledProcedure.input(Start).mutation(async ({ ctx, input }) => {
    try {
      // Один и тот же запрос — в одном виде (адрес в нижнем регистре, MAC через двоеточия…): в истории и отчёте.
      return await startJob(ctx.user.id, input.mode, normalizeGoogleQuery(input.mode, input.query), hunter!, { timeoutMs: google.timeoutMs, minIntervalMs: google.minIntervalMs, log }, ctx.deps.transientSearches);
    } catch (e) {
      if (e instanceof GoogleBusy) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'GOOGLE_BUSY', cause: e });
      throw e;
    }
  }),

  job: authedProcedure.input(z.object({ id: JobId })).query(async ({ ctx, input }) => {
    const j = getJob(ctx.user.id, input.id)
      ?? await ctx.deps.transientSearches?.get<NonNullable<ReturnType<typeof getJob>>>(ctx.user.id, 'google', input.id);
    if (!j) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    return j;
  }),

  cancel: authedProcedure.input(z.object({ id: JobId })).mutation(({ ctx, input }) => cancelJob(ctx.user.id, input.id)),

  recent: authedProcedure.query(({ ctx }) => {
    const local = recentJobs(ctx.user.id);
    return ctx.deps.transientSearches?.recent(ctx.user.id, 'google', local) ?? local;
  }),
});
