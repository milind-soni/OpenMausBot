// The Pointer helper as a child process. Started directly, never through LaunchServices: macOS then counts it as part
// of this app, so it runs under this app's own Accessibility and Screen Recording grants. It exits when stdin closes.
import { parsePointerLine, pointerCommand } from "./point-protocol.mjs";

/** After these, a helper that keeps failing fast is left stopped until the next start() or restart(). */
const RESTART_DELAYS_MS = [1_000, 5_000, 15_000];
const STOP_GRACE_MS = 1_500;
/** A helper that ran this long before it stopped starts again from the first delay. */
const STEADY_MS = 60_000;

/**
 * `binary()`: the helper's executable, or a promise of it (a development build may still be compiling); null where
 * there is none. `onEvent(event)`: each event the helper sends (point-protocol.mjs). `onStart()`: a helper is running,
 * ready for its first commands.
 */
export function createPointerHelper({ spawn, binary, ownerPid = process.pid, args = [], onEvent, onStart = () => {}, onStop = () => {}, log = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, delays = RESTART_DELAYS_MS }) {
  let child = null, wanted = false, timer = null, failures = 0, startedAt = 0, starting = null;

  const schedule = () => {
    if (!wanted || timer) return;
    if (failures >= delays.length) { log("pointer helper keeps failing; left stopped"); return; }
    const wait = delays[failures];
    failures += 1;
    timer = setTimer(() => { timer = null; void launch(); }, wait);
  };

  async function launch() {
    if (!wanted || child || starting) return;
    starting = Promise.resolve().then(() => binary()).catch(error => { log(`pointer helper unavailable: ${error?.message ?? error}`); return null; });
    const path = await starting;
    starting = null;
    if (!wanted || child) return;
    if (!path) { schedule(); return; }
    let proc;
    try {
      proc = spawn(path, ["--owner-pid", String(ownerPid), ...args], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      log(`pointer helper did not start: ${error?.message ?? error}`);
      schedule();
      return;
    }
    child = proc;
    startedAt = now();
    let buffer = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const event = parsePointerLine(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (event && child === proc) onEvent(event);
      }
      if (buffer.length > 64 * 1024) buffer = "";
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", chunk => log(`pointer helper: ${String(chunk).trim().slice(0, 500)}`));
    proc.stdin.on("error", () => {});
    proc.on("error", error => log(`pointer helper failed: ${error?.message ?? error}`));
    proc.on("close", (code, signal) => {
      if (child !== proc) return;
      child = null;
      onStop();
      if (!wanted) return;
      if (now() - startedAt >= STEADY_MS) failures = 0;
      log(`pointer helper stopped (${signal ?? code})`);
      schedule();
    });
    onStart();
  }

  function end() {
    const proc = child;
    child = null;
    if (!proc) return;
    proc.stdin.end();
    const kill = setTimer(() => { try { proc.kill(); } catch {} }, STOP_GRACE_MS);
    proc.once("close", () => clearTimer(kill));
  }

  return {
    start() {
      if (!wanted) failures = 0;
      wanted = true;
      void launch();
    },
    stop() {
      wanted = false;
      if (timer) clearTimer(timer);
      timer = null;
      failures = 0;
      end();
    },
    /** A fresh helper, as after Accessibility is allowed: a running one may not pick a new grant up. */
    restart() {
      if (!wanted) return;
      end();
      failures = 0;
      void launch();
    },
    send(type, fields) {
      if (!child) return false;
      try {
        child.stdin.write(pointerCommand(type, fields));
        return true;
      } catch {
        return false;
      }
    },
    running: () => child !== null,
  };
}
