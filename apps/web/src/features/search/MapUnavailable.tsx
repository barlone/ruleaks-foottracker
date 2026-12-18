import { MapPinOff } from 'lucide-react';
import { t } from '../../lib/i18n.ts';

/** Вместо карты, которую браузер не смог нарисовать (нет WebGL2). pick — карта выбора точки: искать можно и без неё. */
export function MapUnavailable({ pick }: { pick?: boolean }) {
  return (
    <div role="alert" className="absolute inset-0 grid place-items-center rounded-xl border border-warn/30 bg-panel p-6 text-center">
      <div className="max-w-md space-y-2 text-sm">
        <MapPinOff size={28} className="mx-auto text-warn" />
        <div className="font-semibold text-warn">{t('Карту показать не удалось: браузер не даёт доступ к WebGL.')}</div>
        <div className="text-dim">{t('Включите аппаратное ускорение в настройках браузера и перезапустите его или откройте сайт в другом браузере.')}</div>
        {pick && <div>{t('Искать можно и без карты: введите координаты и радиус в поля.')}</div>}
      </div>
    </div>
  );
}
