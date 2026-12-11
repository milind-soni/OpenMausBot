/** How many actions a Cloud that sends them side by side runs on this computer at once; the Cloud sends no more. */
export const SIDE_BY_SIDE = 4;
const onScreen = action => action.startsWith("computer_");

/** The actions a lent computer runs now, by job id. `parallel(envId)`: that Cloud sends several at once; any other
 * gets one at a time. Never two screen actions at once, so a failed one may reset the screen connection. */
export function lentJobs(parallel) {
  const running = new Map();
  return {
    /** Why this computer can't take `action` from `envId` now, or null. */
    refusal(envId, action) {
      const now = [...running.values()];
      if (now.some(job => job.env !== envId)) return "This computer is busy with another server";
      return now.length && (!parallel(envId) || now.length >= SIDE_BY_SIDE || (onScreen(action) && now.some(job => onScreen(job.action))))
        ? "This computer is busy. Wait for its current action to finish." : null;
    },
    start(id, envId, action) { running.set(id, { env: envId, action }); },
    end(id) { running.delete(id); },
    on(envId) { return [...running.values()].some(job => job.env === envId); },
    /** One running action for the menu, or null. */
    first() { return running.values().next().value ?? null; },
  };
}

/** Keeps a running job leased: `lease()` once now (`now`) and every second, aborting the job when the Cloud no longer
 * wants it or can't be asked, and renewing its screen hold while it runs. `stop` ends it and waits for a renewal in flight. */
export function keepLeased({ gate, lease, abort, renew }) {
  let leasing = false, ended = false, renewal = null;
  const once = async () => {
    if (leasing) return;
    leasing = true;
    try {
      await gate();
      if (!(await lease()).active) abort();
      if (!ended) await (renewal = renew());
    } catch { abort(); }
    finally { leasing = false; renewal = null; }
  };
  const heartbeat = setInterval(() => void once(), 1000);
  return { now: once, stop: async () => { clearInterval(heartbeat); ended = true; await renewal?.catch(() => {}); } };
}

const CHANGES = new Set(["write_file", "edit_file", "append_file", "delete_file"]);
/** The jobs that must not overlap: calls to one tool server share its one connection (and its stop), and changes to
 * files read, check and write in steps, so all changes take one lane (a Mac's folders ignore case, so a path is no key). */
const laneOf = operation => operation.action.startsWith("mcp_") ? `mcp:${operation.server?.name}` : CHANGES.has(operation.action) ? "files" : null;

/** Runs `work` after every earlier job in the same lane has finished; a job stopped while it waits never runs. */
export function jobLanes() {
  const lanes = new Map();
  return async (operation, signal, work) => {
    const key = laneOf(operation);
    if (!key) return work();
    const before = lanes.get(key) ?? Promise.resolve();
    let done;
    const tail = before.then(() => new Promise(resolve => { done = resolve; }));
    lanes.set(key, tail);
    let onAbort;
    try {
      await Promise.race([before, new Promise((_, reject) => { onAbort = () => reject(signal.reason); if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true }); })]);
      return await work();
    } finally {
      signal.removeEventListener("abort", onAbort);
      void before.then(() => { done(); if (lanes.get(key) === tail) lanes.delete(key); });
    }
  };
}

/** Each bot that acted on a computer lately, by computer and bot name: held while any of its jobs runs, then kept for
 * `ms` after the last one ends. */
export function actingBots(changed, ms) {
  const acting = new Map();
  const keyOf = (id, by) => `${id}\n${by.name}`;
  return {
    /** `held`: one of its jobs starts; otherwise one ends. */
    acted(id, by, held = false) {
      const key = keyOf(id, by), entry = acting.get(key);
      const jobs = Math.max(0, (entry?.jobs ?? 0) + (held ? 1 : -1));
      clearTimeout(entry?.timer);
      const timer = jobs ? null : setTimeout(() => { acting.delete(key); changed(); }, ms);
      timer?.unref?.();
      acting.set(key, { env: id, by, timer, jobs });
    },
    /** One of its jobs ends where the bot must not be named again. */
    forgetHeld(id, by) { const key = keyOf(id, by), entry = acting.get(key); if (entry?.timer === null && !--entry.jobs) acting.delete(key); },
    forget(id) { for (const [key, entry] of acting) if (id === undefined || entry.env === id) { clearTimeout(entry.timer); acting.delete(key); } },
    values: () => acting.values(),
  };
}
