/** Run `worker` over `items` with at most `size` in flight; stops picking new items once `stop()` is true. */
export async function pool<T>(items: T[], size: number, worker: (t: T) => Promise<void>, stop: () => boolean = () => false) {
  let i = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
    while (i < items.length && !stop()) await worker(items[i++]);
  });
  await Promise.all(lanes);
}
