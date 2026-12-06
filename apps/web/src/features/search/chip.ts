import clsx from 'clsx';

/** Кнопка-переключатель (фильтр результата, атрибуты второго шага, базы и даты на карте, колонки списка). */
export const chip = (on: boolean) =>
  clsx(
    'inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] uppercase tracking-wide transition',
    on ? 'border-mint bg-mint/15 text-mint' : 'border-line-soft text-dim hover:border-line hover:text-text',
  );
