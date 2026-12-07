/** Runs at most `limit` pieces of work at once, the rest in the order they asked. A finished piece hands its slot straight
 * to the next one waiting, so a newcomer never slips in past the limit. */
export function startSlots(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (work) => {
    if (running < limit) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}
