import { execFile } from "node:child_process";

/** A port whose /api/health answers with an OpenMausBot server pid that is not the child we just spawned is held by a
 * server left behind by an earlier desktop run (an update relaunch can outlive its child cleanup). The desktop holds the
 * single-instance lock by then, so no other running desktop owns it: the stale server is ours to stop, and leaving it
 * running wedges the launch on the "Opening your workspace" splash until a reboot clears it.
 *
 * The pid is confirmed against a fresh health read before anything is signalled, so a reused pid is never terminated. */

const CONFIRM_TIMEOUT_MS = 2_000;
const STOP_SETTLE_TIMEOUT_MS = 10_000;
const SIGKILL_AFTER_MS = 3_000;

function probeHealth(port, timeoutMs = CONFIRM_TIMEOUT_MS, fetchImpl = globalThis.fetch) {
  return fetchImpl(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(timeoutMs) })
    .then((res) => res.json().catch(() => null))
    .catch(() => null);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultTerminate(pid) {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      // The server child keeps helpers of its own; take the whole tree.
      execFile("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true }, () => resolve());
    });
  }
  try { process.kill(pid, "SIGTERM"); } catch {}
  return Promise.resolve();
}

function ensureKilled(pid, afterMs = SIGKILL_AFTER_MS, sleep = defaultSleep) {
  return sleep(afterMs).then(() => {
    try { process.kill(pid, "SIGKILL"); } catch {}
  });
}

/** Confirm the port still answers as the stale OpenMausBot server we saw, stop it, and wait until the port stops
 * answering with that pid.
 * @param {{
 *   port: number,
 *   stalePid: number,
 *   probe?: (port: number) => Promise<unknown>,
 *   terminate?: (pid: number) => Promise<void> | void,
 *   settleTimeoutMs?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 * }} options
 * @returns {Promise<boolean>} true when the port was freed for the next start pass. */
export async function stopStaleServer({
  port,
  stalePid,
  probe = (p) => probeHealth(p),
  terminate = defaultTerminate,
  settleTimeoutMs = STOP_SETTLE_TIMEOUT_MS,
  sleep = defaultSleep,
  now = Date.now,
}) {
  if (!Number.isInteger(stalePid) || stalePid <= 0) return false;
  // PID reuse guard: only act while the answering identity is the very server we observed.
  const confirmed = await probe(port);
  if (confirmed?.pid !== stalePid || confirmed?.app !== "openmausbot") return false;
  await terminate(stalePid);
  void ensureKilled(stalePid, SIGKILL_AFTER_MS, sleep);
  const startedAt = now();
  for (;;) {
    await sleep(250);
    const body = await probe(port);
    if (body?.pid !== stalePid) return true;
    if (now() - startedAt >= settleTimeoutMs) return false;
  }
}
