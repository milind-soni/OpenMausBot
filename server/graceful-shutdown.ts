export interface GracefulShutdownOptions {
  cleanup: ReadonlyArray<() => void | Promise<void>>;
  exit: (code: number) => void;
  timeoutMs?: number;
  /** Optional drain gate (OMB_DRAIN_ON_STOP=1): waits for active turns before running cleanup; a second call forces stop. */
  drain?: { wait: () => Promise<void>; force: () => void };
}

/** Above the engines' kill path (engine-stop.ts: 0.5 s after end of input, 1.5 s after SIGTERM, 1 s after SIGKILL) and the
 * browsers' close (4 s, then their process trees): engines lead sessions of their own and nothing else stops them. Below the
 * desktop app's wait for the server (electron/main.mjs) and Docker's default 10 s stop timeout, with the 1 s log flush. */
export const SHUTDOWN_DEADLINE_MS = 8_000;

/** A wedged provider cannot keep the child alive, and a normal stop clears browser capabilities so no turn bearer outlives it. */
export function createGracefulShutdown({
  cleanup,
  exit,
  timeoutMs = SHUTDOWN_DEADLINE_MS,
  drain,
}: GracefulShutdownOptions): (code?: number) => void {
  let phase: "idle" | "draining" | "stopping" = "idle";

  const runCleanup = (code: number) => {
    if (phase === "stopping") return;
    phase = "stopping";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    const settled = Promise.allSettled(cleanup.map((job) => Promise.resolve().then(job)))
      .then(() => undefined);

    void Promise.race([settled, deadline]).finally(() => {
      if (timer) clearTimeout(timer);
      exit(code);
    });
  };

  /** `code`: what the process exits with once closed (server/crash-guard.ts passes CRASH_EXIT_CODE); 0 by default. */
  return (code = 0) => {
    if (phase === "stopping") return;
    if (code !== 0) {
      runCleanup(code);
      return;
    }
    if (phase === "draining") {
      drain?.force();
      return;
    }
    if (drain) {
      phase = "draining";
      try {
        void drain.wait().then(() => runCleanup(code), () => runCleanup(code));
      } catch {
        runCleanup(code);
      }
      return;
    }
    runCleanup(code);
  };
}
