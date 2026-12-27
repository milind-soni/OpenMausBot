import { expect } from "vitest";

/** Fails when `run` takes time with more than about the length of its text: one text is 16 times the other, so linear work
 * takes 16 times as long and quadratic work 256 times. The limit sits between, at 64. Both times come from the same
 * machine, so a slow one moves both. The best of three runs drops pauses, and a small time counts as 4 ms so timer
 * noise cannot shrink the limit: pick `size` so quadratic work on `16 * size` takes well over 256 ms. */
export function expectLinearGrowth(run: (text: string) => unknown, make: (size: number) => string, size: number): void {
  const best = (text: string) => {
    let ms = Infinity;
    for (let i = 0; i < 3; i++) {
      const at = performance.now();
      run(text);
      ms = Math.min(ms, performance.now() - at);
    }
    return ms;
  };
  const limit = 64 * Math.max(best(make(size)), 4);
  expect(best(make(size * 16))).toBeLessThan(limit);
}
