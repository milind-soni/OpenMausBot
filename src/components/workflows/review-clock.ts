export function reviewClock(now: number) {
  let since: number | undefined = now;
  let total = 0;
  const elapsed = (at: number) => total + (since === undefined ? 0 : Math.max(0, Math.min(at - since, 60_000)));
  return {
    pause(at: number) { total = elapsed(at); since = undefined; },
    resume(at: number) { total = elapsed(at); since = at; },
    elapsed,
  };
}
