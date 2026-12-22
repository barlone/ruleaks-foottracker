/**
 * Долгий цикл в основном потоке: `await breathe()` раз в несколько сотен шагов отдаёт управление, если работа без
 * перерыва идёт дольше ms, — иначе на это время замерли бы запросы всех пользователей.
 */
export function breather(ms = 20): () => Promise<void> {
  let from = performance.now();
  return async () => {
    if (performance.now() - from < ms) return;
    await new Promise<void>((r) => setImmediate(r));
    from = performance.now();
  };
}
