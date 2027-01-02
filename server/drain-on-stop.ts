export function installStopHandlers(shutdown: () => void): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => shutdown());
  if (drainOnStopEnabled() && process.send) {
    process.on("message", (message) => { if (message === "omb:drain-stop") shutdown(); });
    process.once("disconnect", () => shutdown());
  }
}

export function drainOnStopEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMB_DRAIN_ON_STOP?.trim() === "1";
}

export interface DrainHandle {
  wait(): Promise<void>;
  force(): void;
}

export interface DrainOnStopOptions {
  /** Actively running turns to wait for (direct turns and actively speaking room bots). */
  active(): string[];
  /** Invoked once when draining begins to pause scheduled intake while keeping running turns alive. */
  onDrainStart?(): void;
  pollMs?: number;
  log?: (line: string) => void;
}

export const DRAINING_REFUSAL = "OpenMausBot is draining before stopping. Try again once it is back.";

export interface DrainOnStop {
  draining(): boolean;
  refusal(): string | null;
  assertTurns(): void;
  readonly handle: DrainHandle;
}

export function createDrainOnStop({
  active,
  onDrainStart,
  pollMs = 500,
  log = (line) => console.log(line),
}: DrainOnStopOptions): DrainOnStop {
  let isDraining = false;
  let pending: Promise<void> | null = null;
  let settle: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastKey = "";

  const clear = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const snapshot = (): string[] | null => {
    try {
      return [...new Set(active())].sort();
    } catch {
      log("drain: could not read active turns; continuing shutdown");
      return null;
    }
  };

  const wait = (): Promise<void> => {
    if (pending) return pending;
    isDraining = true;
    try { onDrainStart?.(); } catch (error) {
      log(`drain: intake pause failed (${error instanceof Error ? error.message : String(error)})`);
    }
    const initial = snapshot();
    if (!initial?.length) {
      if (initial) log("drain: no active turns; stopping now");
      pending = Promise.resolve();
      return pending;
    }
    lastKey = initial.join("\0");
    log(`drain: waiting on ${initial.length} turn(s): ${initial.join(", ")}`);
    pending = new Promise<void>((resolve) => {
      settle = () => {
        clear();
        settle = null;
        resolve();
      };
      timer = setInterval(() => {
        const current = snapshot();
        if (!current?.length) {
          if (current) log("drain: all active turns finished; stopping now");
          settle?.();
          return;
        }
        const key = current.join("\0");
        if (key !== lastKey) {
          lastKey = key;
          log(`drain: waiting on ${current.length} turn(s): ${current.join(", ")}`);
        }
      }, pollMs);
      timer.unref?.();
    });
    return pending;
  };

  const force = (): void => {
    if (!settle) return;
    const cut = snapshot();
    log(cut?.length
      ? `drain: forced stop; cutting ${cut.length} turn(s): ${cut.join(", ")}`
      : "drain: forced stop");
    settle();
  };

  return {
    draining: () => isDraining,
    refusal: () => (isDraining ? DRAINING_REFUSAL : null),
    assertTurns() {
      if (isDraining) throw Object.assign(new Error(DRAINING_REFUSAL), { status: 409, code: "draining" });
    },
    handle: { wait, force },
  };
}

export interface ServeChildStopperOptions {
  child: { kill(signal?: NodeJS.Signals | number): boolean; connected?: boolean; send?(message: string, callback: (error: Error | null) => void): boolean };
  childExit: Promise<number>;
  isExited(): boolean;
  isReady?(): boolean;
  drainOnStop: boolean;
  stopEdges(): Promise<void>;
  afterExit(): void;
  killTimeoutMs?: number;
}

/** Coordinates stopping `serve`'s child server. Without drain-on-stop, SIGTERM is followed by SIGKILL after 10 s;
 * with drain-on-stop, the launcher waits for the server to finish draining and forwards a second signal to force stop. */
export function createServeChildStopper({
  child,
  childExit,
  isExited,
  isReady = () => true,
  drainOnStop,
  stopEdges,
  afterExit,
  killTimeoutMs = 10_000,
}: ServeChildStopperOptions) {
  let stopping: Promise<void> | null = null;
  let sentFirst = false;
  let forced = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  // On Windows ChildProcess.kill("SIGTERM") exits immediately, bypassing the server's signal handlers.
  const requestStop = () => {
    if (drainOnStop && child.connected && child.send) {
      child.send("omb:drain-stop", (error) => {
        if (error && !isExited()) child.kill("SIGTERM");
      });
    } else {
      child.kill("SIGTERM");
    }
  };

  const armKill = () => {
    if (killTimer || isExited()) return;
    killTimer = setTimeout(() => {
      if (!isExited()) child.kill("SIGKILL");
    }, killTimeoutMs);
    killTimer.unref?.();
  };

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      await stopEdges();
      if (!isExited()) {
        sentFirst = true;
        requestStop();
        if (!drainOnStop || !isReady()) armKill();
        else if (forced) {
          // A second signal arrived while edges were still shutting down: force immediately after the first signal.
          queueMicrotask(() => {
            if (!isExited()) requestStop();
          });
          armKill();
        }
        await childExit;
        if (killTimer) clearTimeout(killTimer);
        killTimer = undefined;
      }
      afterExit();
    })();
    return stopping;
  };

  const onSignal = (): void => {
    if (!stopping) {
      void stop();
      return;
    }
    if (!drainOnStop || isExited()) return;
    forced = true;
    if (sentFirst) {
      requestStop();
      armKill();
    }
  };

  return {
    stop,
    onSignal,
    isStopping: () => stopping !== null,
  };
}
