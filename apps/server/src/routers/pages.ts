import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { isPagesQuery, PAGES_QUERY_MAX } from '@ft/shared';
import { appConfig } from '../config.ts';
import { allEmailSites } from '../pages/email-sites.ts';
import { cancelJob, getJob, PagesBusy, recentJobs, startJob } from '../pages/jobs.ts';
import { allSites } from '../pages/sites.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';

// «Поиск личных страниц» — по нику или e-mail. По нику сайты берутся из манифеста Sherlock (pages/sites.ts),
// по e-mail — из blackbird + holehe (pages/email-sites.ts); e-mail ищется ещё и по нику из части до @.
// Запросы к сайтам делает сервер (из браузера мешает CORS), прогресс хранится в памяти (pages/jobs.ts).
// Раздел выключается флагом [config] pages-search: тогда config → null, остальное — PAGES_DISABLED.

const pages = appConfig.pages;

const Query = z.string().trim().min(1).max(PAGES_QUERY_MAX).refine(isPagesQuery, 'BAD_QUERY');
const JobId = z.string().min(1).max(64);

const enabledProcedure = activeProcedure.use(({ next }) => {
  if (!pages.enabled) throw new TRPCError({ code: 'NOT_FOUND', message: 'PAGES_DISABLED' });
  return next();
});

export const pagesRouter = router({
  /** null — раздел выключен. */
  config: authedProcedure.query(() =>
    pages.enabled ? { sites: allSites().length, emailSites: allEmailSites(pages.sideEffectProbes).length, timeoutSec: pages.timeoutMs / 1000 } : null,
  ),

  start: enabledProcedure.input(z.object({ username: Query })).mutation(async ({ ctx, input }) => {
    try {
      return await startJob(ctx.user.id, input.username, { timeoutMs: pages.timeoutMs, concurrency: pages.concurrency, sideEffectProbes: pages.sideEffectProbes }, ctx.deps.transientSearches);
    } catch (e) {
      if (e instanceof PagesBusy) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'PAGES_BUSY', cause: e });
      throw e;
    }
  }),

  job: authedProcedure.input(z.object({ id: JobId })).query(async ({ ctx, input }) => {
    const j = getJob(ctx.user.id, input.id)
      ?? await ctx.deps.transientSearches?.get<NonNullable<ReturnType<typeof getJob>>>(ctx.user.id, 'pages', input.id);
    if (!j) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    return j;
  }),

  cancel: authedProcedure.input(z.object({ id: JobId })).mutation(({ ctx, input }) => cancelJob(ctx.user.id, input.id)),

  recent: authedProcedure.query(({ ctx }) => {
    const local = recentJobs(ctx.user.id);
    return ctx.deps.transientSearches?.recent(ctx.user.id, 'pages', local) ?? local;
  }),
});
