import { TRPCError } from '@trpc/server';
import { VkMembersQuery, VkPeopleQuery, vkPeopleProblem } from '@ft/shared';
import { appConfig } from '../config.ts';
import { diagLog } from '../diag.ts';
import { activeProcedure, authedProcedure, router } from '../trpc.ts';
import { searchVkMembers, searchVkPeople, VkGroupError } from '../vk/people.ts';
import { VkError } from '../vk/pool.ts';

// «Поиск по VK» ([config] vk-search): запросы к api.vk.com токенами из пула. Раздел есть, пока в пуле есть живые
// токены (их ведёт администратор). Ничего не хранится — ни истории, ни снимков.

export const vkRouter = router({
  /** null — раздела нет: выключен или нет живых токенов. */
  config: authedProcedure.query(async ({ ctx }) => (appConfig.vk.search && (await ctx.deps.vk.available()) ? { people: true, members: true } : null)),

  /** Люди по имени, дате рождения и родному городу (users.search): до 1000 человек, как их упорядочил VK. */
  people: activeProcedure.input(VkPeopleQuery).mutation(async ({ ctx, input, signal }) => {
    if (!appConfig.vk.search) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    if (vkPeopleProblem(input)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_QUERY' });
    try {
      const res = await searchVkPeople(ctx.deps.vk, input, signal);
      // В журнал — только счётчики и какие уточнения заданы: имя — искомое значение.
      if (ctx.user.settings.diag) {
        const given = [input.day != null && 'день', input.month != null && 'месяц', input.year != null && 'год', input.city && 'город'].filter(Boolean).join(', ');
        diagLog(ctx.user.id, `vk: users.search — уточнения: ${given || 'нет'}; count ${res.total}, получено ${res.items.length}`);
      }
      return res;
    } catch (e) {
      if (!(e instanceof VkError)) throw e;
      if (e.code === 'API') console.warn(`vk: users.search — отказ VK: код ${e.apiCode} ${e.detail}`);
      throw new TRPCError({ code: 'BAD_GATEWAY', message: `VK_${e.code}` });
    }
  }),
  /**
   * Участники группы по имени и уточнениям (users.search с group_id): до 1000 человек. Имя необязательно.
   * Группа — ссылка, короткое имя или номер.
   */
  members: activeProcedure.input(VkMembersQuery).mutation(async ({ ctx, input, signal }) => {
    if (!appConfig.vk.search) throw new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    if (vkPeopleProblem(input, new Date(), true)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'BAD_QUERY' });
    try {
      const res = await searchVkMembers(ctx.deps.vk, input, signal);
      if (ctx.user.settings.diag) {
        const given = [input.q && 'имя', input.day != null && 'день', input.month != null && 'месяц', input.year != null && 'год', input.city && 'город'].filter(Boolean).join(', ');
        diagLog(ctx.user.id, `vk: users.search по группе — задано: ${given || 'ничего'}; участников ${String(res.group.members)}, count ${res.total}, получено ${res.items.length}`);
      }
      return res;
    } catch (e) {
      if (e instanceof VkGroupError) throw new TRPCError({ code: e.code === 'GROUP_NO_ACCESS' ? 'FORBIDDEN' : 'BAD_REQUEST', message: `VK_${e.code}` });
      if (!(e instanceof VkError)) throw e;
      if (e.code === 'API') console.warn(`vk: users.search по группе — отказ VK: код ${e.apiCode} ${e.detail}`);
      throw new TRPCError({ code: 'BAD_GATEWAY', message: `VK_${e.code}` });
    }
  }),
});
