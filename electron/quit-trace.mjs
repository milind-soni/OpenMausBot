// The main process can quit without anything in the app asking it to: issue #9263 saw a voluntary exit every
// 21–28 seconds on macOS with no crash record and no idea of who requested it. By the time `before-quit` runs,
// the requester's stack is gone, so the only way to name it is the moment `quit`/`exit`/`relaunch` is called.
// This wraps them once at module load and writes the calling stack to the log before Electron acts, so a loop
// like that one shows its exact origin. `app.relaunch` is wrapped too: a quit-relaunch loop arms a relaunch
// before quitting, and that arm is the fingerprint of the component that keeps the loop going.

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
      trace(name, args);
      return original.apply(this, args);
    };
    return original;
  };
  const originals = {
    quit: wrap("quit"),
    exit: wrap("exit"),
    relaunch: wrap("relaunch"),
  };
  return {
    /** A signal arrives outside Electron's own calls; name it before the wrapped quit logs its stack. */
    signal(name) {
      trace(`signal ${name}`);
    },
    /** The untraced originals, for code that must bypass the trace. */
    originals,
  };
}
