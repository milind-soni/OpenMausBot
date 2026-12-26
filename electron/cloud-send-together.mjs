// Several of a send's uploads under way at once, so many small ones do not each wait for the one before.

/** Chromium opens at most 6 HTTP/1.1 connections to a host: these leave some for the window's own requests. */
export const AT_ONCE = 4;
/** What may be under way together, so a slow link still finishes each within a request's two minutes. */
export const BYTES_AT_ONCE = 2 * 1024 * 1024;

/**
 * Runs `work(item)` for each of `items`, started in order. One whose `sizeOf(item)` is BYTES_AT_ONCE or more goes alone.
 * Once one throws, no more start, and its error is thrown when those under way have ended.
 * @template T
 * @param {readonly T[]} items
 * @param {(item: T) => number} sizeOf
 * @param {(item: T) => Promise<void>} work
 */
export async function together(items, sizeOf, work) {
  const underWay = new Set(), errors = [];
  let bytes = 0;
  for (const item of items) {
    const size = Math.min(Math.max(sizeOf(item), 1), BYTES_AT_ONCE);
    while (underWay.size >= AT_ONCE || bytes + size > BYTES_AT_ONCE) await Promise.race(underWay);
    if (errors.length) break;
    bytes += size;
    const run = Promise.resolve(item).then(work).catch((error) => { errors.push(error); }).finally(() => { bytes -= size; underWay.delete(run); });
    underWay.add(run);
  }
  await Promise.all(underWay);
  if (errors.length) throw errors[0];
}
