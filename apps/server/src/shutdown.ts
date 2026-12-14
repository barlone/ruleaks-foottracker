import type { FastifyInstance } from 'fastify';

// Вызов closeIdleConnections при старте остановки пропускает активные сокеты,
// которые перейдут в keep-alive после отправки последнего ответа.
export async function closeHttp(app: FastifyInstance) {
  const closed = app.close();
  const idle = setInterval(() => app.server.closeIdleConnections(), 100);
  try {
    await closed;
  } finally {
    clearInterval(idle);
  }
}

// Прекращаем приём запросов и захват заданий сразу. Пул остаётся доступным до конца записи.
export async function shutdown(steps: {
  http(): Promise<unknown>;
  tasks(): Promise<unknown>;
  archives(): Promise<unknown>;
  activity(): Promise<unknown>;
  database(): Promise<unknown>;
}, timeout = 60_000) {
  const drain = async () => {
    const stopped = await Promise.allSettled([steps.http(), steps.tasks()]);
    await steps.archives();
    await steps.activity();
    await steps.database();
    for (const result of stopped) if (result.status === 'rejected') throw result.reason;
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([drain(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('SHUTDOWN_TIMEOUT')), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
