import { errorText } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';
import { toast } from '../../lib/toast.ts';
import { trpc } from '../../lib/trpc.ts';

/** Изменения отслеживаний. Действие считается законченным, когда обновлён и список: кнопка не мигает прежним видом. */
export function useTrackingOps() {
  const utils = trpc.useUtils();
  const onError = (e: unknown) => toast(errorText(e), 'error');
  const refresh = async () => {
    void utils.trackings.check.invalidate();
    await utils.trackings.list.invalidate();
  };
  const add = trpc.trackings.add.useMutation({
    onSuccess: async (_r, { tgid }) => {
      await refresh();
      toast(t('Комментарии пользователя {id} отслеживаются', { id: tgid }));
    },
    onError,
  });
  const remove = trpc.trackings.remove.useMutation({
    onSuccess: async (_r, { tgid }) => {
      await refresh();
      toast(t('Пользователь {id} убран из отслеживаний', { id: tgid }));
    },
    onError,
  });
  const freeze = trpc.trackings.freeze.useMutation({ onSuccess: refresh, onError });
  const seenAttrs = trpc.trackings.seenAttrs.useMutation({ onSuccess: () => utils.trackings.check.invalidate(), onError });
  return { add, remove, freeze, seenAttrs };
}
