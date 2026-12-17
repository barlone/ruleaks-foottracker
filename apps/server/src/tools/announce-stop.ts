import { config } from '../config.ts';
import { ANNOUNCE_PATH, announceSignature } from '../maintenance.ts';

// Предупредить открытые вкладки об остановке сервиса и дождаться срока (service-stop.sh, service-restart.sh):
//   node --import tsx apps/server/src/tools/announce-stop.ts [секунд, по умолчанию 15]
// Ctrl+C отменяет объявление (код 130 — скрипт сервис не останавливает). Предупредить не удалось — код 1.

const sec = Number(process.argv[2] ?? 15);
if (!Number.isInteger(sec) || sec < 1 || sec > 600) {
  console.error('Укажите число секунд от 1 до 600');
  process.exit(1);
}

const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
const base = `http://${host.includes(':') ? `[${host}]` : host}:${config.port}`;

async function announce(seconds: number): Promise<{ tabs: number; users: number }> {
  const ts = Date.now();
  const res = await fetch(base + ANNOUNCE_PATH, {
    method: 'POST',
    // Origin — как у страниц сайта: его требует same-origin.ts.
    headers: { 'Content-Type': 'application/json', Origin: config.siteUrl || base },
    body: JSON.stringify({ ts, sec: seconds, sig: announceSignature(config.cookieSecret, ts, seconds) }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) throw new Error('запущенная версия ещё не умеет предупреждать');
  if (!res.ok) throw new Error(`сервер ответил ${res.status} ${(await res.text()).slice(0, 200)}`);
  return await res.json() as { tabs: number; users: number };
}

try {
  const { tabs, users } = await announce(sec);
  console.log(`Предупреждены: пользователей ${users}, вкладок ${tabs}. Остановка через ${sec} с (Ctrl+C — отменить).`);
} catch (e) {
  const cause = (e as { cause?: { code?: string } }).cause?.code;
  console.error(`Предупредить пользователей не удалось: ${cause === 'ECONNREFUSED' ? 'сервис не запущен' : (e as Error).message}`);
  process.exit(1);
}

process.on('SIGINT', () => {
  announce(0).then(() => console.log('\nОстановка отменена.'), (e: Error) => console.error(`\nНе удалось снять предупреждение: ${e.message}`))
    .finally(() => process.exit(130));
});
setTimeout(() => process.exit(0), sec * 1000);
