// A macOS app can quit without anything in the app asking it to: `before-quit`
// runs after the requester's stack is gone, so the log never names who asked.
// Electron calls `app.quit`/`exit`/`relaunch` synchronously from the requester,
// so wrapping them once at module load captures the calling stack. A process
// signal arrives outside those calls, so it gets its own listener that names it
// before the wrapped quit logs.

/** @param {{ quit?: Function, exit?: Function, relaunch?: Function }} app
 * @param {{ log?: (line: string) => void, stack?: () => string }} [options] */
export function installQuitTrace({ app, log = console.error, stack = () => new Error().stack }) {
  const describe = (args) => args.map((a) => (typeof a === "object" && a !== null ? JSON.stringify(a) : String(a))).join(", ");
  const trace = (name, args = []) => {
    try {
      log(`[quit-trace] app.${name}(${describe(args)}) requested from:\n${stack()}`);
    } catch {
      // Tracing must never break the quit it watches.
    }
  };
  const wrap = (name) => {
    const original = app[name];
    if (typeof original !== "function") return null;
    app[name] = function (...args) {
      // A relaunch can carry a deep link whose package URL holds a credential; the stack alone names the caller.
      trace(name, name === "relaunch" ? ["<arguments omitted>"] : args);
      return original.apply(this, args);
    };
    return original;
  };
  const originals = {
    quit: wrap("quit"),
    exit: wrap("exit"),
    relaunch: wrap("relaunch"),
  };
  // Each signal names itself: a log that only says "SIGINT/SIGTERM" cannot tell
  // which one actually arrived when a shutdown is later read back.
  const nameSignal = (signal) => trace(`signal ${signal}`);
  process.once("SIGINT", () => nameSignal("SIGINT"));
  process.once("SIGTERM", () => nameSignal("SIGTERM"));
  return {
    /** The untraced originals, for code that must bypass the trace. */
    originals,
  };
}
