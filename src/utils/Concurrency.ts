/**
 * Run a task for every item, at most `limit` at a time, started in order. After
 * a failure no new task starts, and running ones finish before it is thrown.
 */
export async function forEachConcurrent<T>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<void>
): Promise<void> {
  const queue = items.entries();
  const failures: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (const [index, item] of queue) {
      if (failures.length > 0) return;
      try {
        await task(item, index);
      } catch (error) {
        failures.push(error);
      }
    }
  }));
  if (failures.length > 0) throw failures[0];
}
