import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { Timer } from 'lucide-react';
import { maintenance, useMaintenanceWatch } from '../lib/maintenance.ts';
import { useStore } from '../lib/store.ts';
import { t, tn } from '../lib/i18n.ts';
import { Button, Spinner } from './ui.tsx';

/**
 * Остановка сервиса на обновление: отсчёт поверх всех окон, затем экран «Приложение обновляется…» до возвращения
 * сервера. Окно отсчёта сворачивается в плашку, иначе оно само мешало бы сохранить начатое.
 */
export function Maintenance({ userId, failed }: { userId: string | null; failed: boolean }) {
  const client = useQueryClient();
  useMaintenanceWatch(userId, failed, () => void client.invalidateQueries());
  const phase = useStore(maintenance);
  if (phase.kind === 'ok') return null;
  return createPortal(phase.kind === 'down' ? <Updating /> : <Countdown key={phase.deadline} deadline={phase.deadline} />, document.body);
}

// Открытое окно (Radix) закрывается от щелчка мимо него — щелчки по предупреждению до него не доходят; фокус остаётся
// в поле, которое правят. pointer-events-auto — при открытом окне Radix отключает мышь на всём body.
const apart = {
  onPointerDown: (e: SyntheticEvent) => e.stopPropagation(),
  onMouseDown: (e: SyntheticEvent) => e.preventDefault(),
};

function Countdown({ deadline }: { deadline: number }) {
  const left = () => Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
  const [n, setN] = useState(left);
  const [small, setSmall] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setN(left()), 250);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deadline]);

  if (small) {
    return (
      <div {...apart} className="pointer-events-none fixed inset-x-0 top-2 z-[100] flex justify-center px-4">
        <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-warn/60 bg-panel px-4 py-2 text-sm text-warn shadow-glow">
          <Timer size={16} /> {t('Обновление через {n} с — сохраните изменения', { n })}
        </div>
      </div>
    );
  }
  return (
    <div {...apart} className="pointer-events-auto fixed inset-0 z-[100] grid place-items-center bg-bg/70 p-4 backdrop-blur-sm">
      <div role="alertdialog" aria-label={t('Приложение приостановится для обновления')} className="w-full max-w-lg space-y-4 rounded-2xl border border-warn/60 bg-panel p-6 shadow-glow">
        <div className="label-mono">{t('Приложение приостановится для обновления')}</div>
        <div className="flex items-center gap-5">
          <div aria-hidden className="w-20 shrink-0 text-center font-mono text-5xl font-bold tabular-nums text-warn">{n}</div>
          <div className="space-y-2 text-sm">
            <p className="font-semibold">{tn(n, 'Через {n} секунду сервис приостановится.|Через {n} секунды сервис приостановится.|Через {n} секунд сервис приостановится.')}</p>
            <p>{t('Сохраните или отмените последние изменения и приостановите работу: несохранённое пропадёт. Входить заново не понадобится.')}</p>
            <p className="text-dim">{t('Идущие поиски личных страниц, Google и Email прервутся, «Поиск списком» продолжится сам.')}</p>
          </div>
        </div>
        <div className="flex justify-end">
          <Button type="button" onClick={() => setSmall(true)}>{t('Свернуть и завершить работу')}</Button>
        </div>
      </div>
    </div>
  );
}

function Updating() {
  const box = useRef<HTMLDivElement>(null);
  // Под экраном остаётся страница, возможно с открытым окном и полем в фокусе (Radix возвращает его туда сам):
  // inert отключает в ней и ввод, и мышь.
  useEffect(() => {
    const rest = [...document.body.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el !== box.current && !el.inert);
    for (const el of rest) el.inert = true;
    return () => { for (const el of rest) el.inert = false; };
  }, []);
  return (
    <div ref={box} {...apart} role="alert" className="pointer-events-auto fixed inset-0 z-[100] grid place-items-center bg-bg/90 p-4 backdrop-blur-sm">
      <div className="w-full max-w-lg space-y-3 rounded-2xl border border-line bg-panel p-8 text-center shadow-glow">
        <div className="flex justify-center"><Spinner className="size-8" /></div>
        <div className="text-lg font-semibold">{t('Приложение обновляется, подождите немного...')}</div>
        <div className="text-sm text-dim">{t('Страница откроется сама, как только обновление закончится.')}</div>
      </div>
    </div>
  );
}
