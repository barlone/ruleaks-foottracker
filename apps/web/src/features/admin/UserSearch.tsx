import clsx from 'clsx';
import { Search, X } from 'lucide-react';
import { Input, Spinner } from '../../components/ui.tsx';
import { t } from '../../lib/i18n.ts';

/** Поле поиска пользователя над таблицей раздела администратора (состояние — useUserSearch). */
export function UserSearchInput({ query, onChange, pending, className }: { query: string; onChange: (text: string) => void; pending: boolean; className?: string }) {
  return (
    <span className={clsx('relative flex w-full max-w-sm items-center', className)}>
      <Search size={14} className="pointer-events-none absolute left-2.5 text-mute" />
      <Input
        value={query}
        onChange={(e) => onChange(e.target.value)}
        placeholder={t('Имя, @ник, ID или токен')}
        title={t('Найти пользователя по имени, никнейму, Telegram ID, id на сайте или выданному ему токену')}
        autoComplete="off"
        spellCheck={false}
        className="h-9 min-w-0 flex-1 pl-8 pr-8 text-sm"
      />
      {pending && <Spinner className="absolute right-2.5" />}
      {!!query && !pending && (
        <button type="button" title={t('Сбросить поиск')} onClick={() => onChange('')} className="absolute right-2 cursor-pointer text-mute hover:text-text">
          <X size={14} />
        </button>
      )}
    </span>
  );
}
