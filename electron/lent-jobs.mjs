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
