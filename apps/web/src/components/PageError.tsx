import { Link, useRouter, type ErrorComponentProps } from '@tanstack/react-router';
import { SearchX, TriangleAlert } from 'lucide-react';
import { t } from '../lib/i18n.ts';
import { Button } from './ui.tsx';

/** Файл страницы не загрузился: вкладка открыта до обновления сайта и просит файл со старым именем. */
const isChunkError = (e: unknown) =>
  /dynamically imported module|Importing a module script failed|error loading dynamically|Unable to preload CSS/i.test(e instanceof Error ? e.message : String(e));

/**
 * Экран ошибки отрисовки страницы — вместо английского «Something went wrong» роутера. Стоит на месте страницы:
 * боковая панель остаётся, можно уйти в другой раздел. Работает и без загруженного словаря (тогда по-русски).
 */
export function PageError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const chunk = isChunkError(error);
  const details = error instanceof Error ? error.message : String(error);
  const retry = () => {
    reset();
    void router.invalidate();
  };
  return (
    <div role="alert" className="grid min-h-[60vh] place-items-center p-6">
      <div className="w-full max-w-lg space-y-4 rounded-2xl border border-warn/30 bg-panel p-6 text-center">
        <TriangleAlert size={32} className="mx-auto text-warn" />
        <div className="text-lg font-bold text-text">{chunk ? t('Сайт обновился') : t('Не удалось показать страницу')}</div>
        <div className="text-sm text-dim">
          {chunk
            ? t('Эта вкладка открыта до обновления сайта. Обновите страницу, чтобы продолжить.')
            : t('На странице произошла ошибка. Обновите страницу; если ошибка повторяется, сообщите администратору.')}
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="primary" onClick={() => window.location.reload()}>{t('Обновить страницу')}</Button>
          {!chunk && <Button onClick={retry}>{t('Попробовать снова')}</Button>}
        </div>
        {!chunk && details && (
          <details className="text-left">
            <summary className="cursor-pointer font-mono text-xs text-mute hover:text-dim">{t('Технические сведения')}</summary>
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-bg/70 p-2 font-mono text-xs text-dim">{details}</pre>
          </details>
        )}
      </div>
    </div>
  );
}

/** Адреса нет среди страниц сайта — вместо английского «Not Found» роутера. */
export function PageNotFound() {
  return (
    <div className="grid min-h-[60vh] place-items-center p-6">
      <div className="w-full max-w-lg space-y-4 rounded-2xl border border-line bg-panel p-6 text-center">
        <SearchX size={32} className="mx-auto text-mute" />
        <div className="text-lg font-bold text-text">{t('Страница не найдена')}</div>
        <div className="text-sm text-dim">{t('Такого адреса на сайте нет. Проверьте ссылку или выберите раздел.')}</div>
        <Link to="/" className="inline-flex h-10 items-center rounded-lg border border-line bg-mint/5 px-4 text-sm font-semibold text-mint hover:border-mint/50 hover:bg-mint/10">
          {t('На главную')}
        </Link>
      </div>
    </div>
  );
}
