// The ssh tunnels to servers this app set up: one `ssh -N -L` per saved server that has `ssh`, kept open while the app
// runs and opened again (with backoff) when it drops, so the saved address keeps answering after a restart or sleep.
//
// Open risk: while a tunnel is open, any program on this computer that reaches 127.0.0.1:<local port> talks to that
// server as its owner would from there (a self-hosted server trusts its own loopback). A program running as this user
// could already ssh there itself; another account on this computer could not, and can reach the port.
import { sshProblem } from "./server-install-plan.mjs";

const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const HEALTH_EVERY_MS = 500;
const HEALTH_FOR_MS = 20_000;
const RECHECK_MS = 15_000;

/** `up`: the server answers through the tunnel. `noServer`: ssh is connected and nothing answers there. `down`: ssh
 * isn't connected (`problem` says why, as sshProblem names it, or `port` when this computer's end is taken). */
export function createSshTunnels({ client, fetch: fetchImpl = fetch, onChange = () => {}, log = () => {}, timers = { setTimeout, clearTimeout } }) {
  const tunnels = new Map();
  const changed = () => onChange(view());

  function view() {
    return Object.fromEntries([...tunnels].map(([id, tunnel]) => [id, { state: tunnel.state, ...(tunnel.problem ? { problem: tunnel.problem } : {}) }]));
  }

  const keyOf = (ssh) => JSON.stringify([ssh.target, ssh.sshPort ?? null, ssh.localPort, ssh.remotePort]);

  async function answers(port) {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3_000) });
      const body = await response.json().catch(() => null);
      return response.ok && body?.app === "openmausbot";
    } catch { return false; }
  }

  function set(tunnel, state, problem = null) {
    if (tunnel.state === state && tunnel.problem === problem) return;
    tunnel.state = state;
    tunnel.problem = problem;
    if (state === "up") tunnel.waiters.splice(0).forEach((resolve) => resolve(true));
    changed();
  }

  function watch(tunnel, child) {
    const started = Date.now();
    const poll = async () => {
      if (tunnel.child !== child || tunnel.stopped) return;
      if (await answers(tunnel.ssh.localPort)) {
        set(tunnel, "up");
        if (tunnel.child === child) tunnel.poll = timers.setTimeout(poll, RECHECK_MS);
        return;
      }
      if (tunnel.child !== child) return;
      if (Date.now() - started > HEALTH_FOR_MS) set(tunnel, "noServer");
      tunnel.poll = timers.setTimeout(poll, tunnel.state === "connecting" ? HEALTH_EVERY_MS : RECHECK_MS);
    };
    tunnel.poll = timers.setTimeout(poll, HEALTH_EVERY_MS);
  }

  function open(tunnel) {
    timers.clearTimeout(tunnel.retry);
    timers.clearTimeout(tunnel.poll);
    if (tunnel.stopped) return;
    if (tunnel.state !== "down") set(tunnel, "connecting");
    let stderr = "";
    const child = client.forward(tunnel.ssh.target, { local: tunnel.ssh.localPort, remote: tunnel.ssh.remotePort, sshPort: tunnel.ssh.sshPort });
    tunnel.child = child;
    tunnel.opened = Date.now();
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.once("error", () => {});
    child.once("close", () => {
      if (tunnel.child !== child) return;
      tunnel.child = null;
      timers.clearTimeout(tunnel.poll);
      if (tunnel.stopped) return;
      // A tunnel that stayed up a while starts its backoff over.
      if (Date.now() - tunnel.opened > 60_000) tunnel.attempts = 0;
      const problem = /Address already in use|cannot listen to port|Could not request local forwarding/i.test(stderr) ? "port" : sshProblem(stderr);
      log(`ssh tunnel ${tunnel.id}: closed (${problem})`);
      set(tunnel, "down", problem);
      tunnel.retry = timers.setTimeout(() => open(tunnel), BACKOFF_MS[Math.min(tunnel.attempts++, BACKOFF_MS.length - 1)]);
    });
    watch(tunnel, child);
  }

  function stop(id) {
    const tunnel = tunnels.get(id);
    if (!tunnel) return;
    tunnel.stopped = true;
    timers.clearTimeout(tunnel.retry);
    timers.clearTimeout(tunnel.poll);
    tunnel.child?.kill("SIGTERM");
    tunnel.child = null;
    tunnel.waiters.splice(0).forEach((resolve) => resolve(false));
    tunnels.delete(id);
    changed();
  }

  /** `held`: opened before its entry is saved, so a sync of the saved list leaves it alone until it is in the list. */
  function ensure(id, ssh, held = true) {
    const existing = tunnels.get(id);
    if (existing && existing.key === keyOf(ssh)) {
      if (!held) existing.held = false;
      return existing;
    }
    if (existing) stop(id);
    const tunnel = { id, ssh, key: keyOf(ssh), held, state: "connecting", problem: null, attempts: 0, child: null, retry: null, poll: null, stopped: false, waiters: [], opened: 0 };
    tunnels.set(id, tunnel);
    open(tunnel);
    changed();
    return tunnel;
  }

  return {
    view,
    /** Opens a tunnel for each saved entry with `ssh` and closes the rest. */
    sync(environments) {
      const wanted = new Map((environments ?? []).filter((entry) => entry?.ssh).map((entry) => [entry.id, entry.ssh]));
      for (const [id, tunnel] of [...tunnels]) if (!wanted.has(id) && !tunnel.held) stop(id);
      for (const [id, ssh] of wanted) ensure(id, ssh, false);
    },
    /** Opens one for an entry about to be saved. */
    ensure: (id, ssh) => ensure(id, ssh, true),
    stop,
    /** Drops the connection and opens it again now. */
    reconnect(id) {
      const tunnel = tunnels.get(id);
      if (!tunnel) return false;
      tunnel.attempts = 0;
      const child = tunnel.child;
      tunnel.child = null;
      child?.kill("SIGTERM");
      set(tunnel, "connecting");
      open(tunnel);
      return true;
    },
    /** Resolves true once the server answers through the tunnel, false after `ms`. */
    ready(id, ms = 15_000) {
      const tunnel = tunnels.get(id);
      if (!tunnel) return Promise.resolve(false);
      if (tunnel.state === "up") return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = timers.setTimeout(() => { tunnel.waiters = tunnel.waiters.filter((waiter) => waiter !== finish); resolve(false); }, ms);
        const finish = (value) => { timers.clearTimeout(timer); resolve(value); };
        tunnel.waiters.push(finish);
      });
    },
    stopAll() {
      for (const id of [...tunnels.keys()]) stop(id);
    },
  };
}
