/** Lets callers through in the order they asked until they have used `budgetMs` of one pass of the event loop, and the
 * rest in the passes after it, so work that starts together leaves room for everything else the server has to answer.
 * Null when nobody is ahead: go now. */
export function loopPace(budgetMs: number, now: () => number = () => performance.now()): () => Promise<void> | null {
  let taken = false, until = 0;
  const waiting: Array<() => void> = [];
  const letThrough = () => {
    const next = waiting.shift();
    if (!next) { taken = false; return; }
    next();
    afterMicrotasks(() => { if (now() < until) letThrough(); else setImmediate(nextPass); });
  };
  const nextPass = () => {
    until = now() + budgetMs;
    letThrough();
  };
  return () => {
    if (taken) return new Promise((resolve) => waiting.push(resolve));
    taken = true;
    setImmediate(nextPass);
    return null;
  };
}

/** Node (24) empties the microtask queue before it runs a tick asked for in a microtask. */
const afterMicrotasks = (run: () => void) => queueMicrotask(() => process.nextTick(run));

const TURN_STARTS_MS_PER_PASS = 50;

/** The one line every one-to-one turn on this server starts in. */
export const turnStarts = loopPace(TURN_STARTS_MS_PER_PASS);
