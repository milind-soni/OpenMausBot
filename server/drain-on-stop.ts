// Opt-in drain on stop (OMB_DRAIN_ON_STOP=1 / `serve --drain-on-stop`):
// On the first SIGTERM/SIGINT, the server stops intake and waits for actively running turns to finish (direct turns
// and actively speaking room bots — never `groupThreadIsWorking`, which spans an entire goal run). A second signal
// forces the stop and logs the turns cut. Default behavior without this opt-in stays unchanged.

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

  const snapshot = (): string[] => [...new Set(active())].sort();

  const wait = (): Promise<void> => {
    if (pending) return pending;
    isDraining = true;
    try { onDrainStart?.(); } catch (error) {
      log(`drain: intake pause failed (${error instanceof Error ? error.message : String(error)})`);
    }
    const initial = snapshot();
    if (!initial.length) {
      log("drain: no active turns; stopping now");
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
        if (!current.length) {
          log("drain: all active turns finished; stopping now");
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
    log(cut.length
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
  child: { kill(signal?: NodeJS.Signals | number): boolean };
  childExit: Promise<number>;
  isExited(): boolean;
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
  drainOnStop,
  stopEdges,
  afterExit,
  killTimeoutMs = 10_000,
}: ServeChildStopperOptions) {
  let stopping: Promise<void> | null = null;
  let sentFirst = false;
  let forced = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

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
        child.kill("SIGTERM");
        if (!drainOnStop) armKill();
        else if (forced) {
          // A second signal arrived while edges were still shutting down: force immediately after the first signal.
          queueMicrotask(() => {
            if (!isExited()) child.kill("SIGTERM");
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
      child.kill("SIGTERM");
      armKill();
    }
  };

  return {
    stop,
    onSignal,
    isStopping: () => stopping !== null,
  };
}
