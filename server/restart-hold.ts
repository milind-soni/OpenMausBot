// The hold an update takes on this server just before it restarts it: taken only while nothing runs here, it refuses every
// new turn from then until the restart ends this process. An update that does not go ahead lets it go, or it ends by
// itself unless renewed.

/** How long a hold lasts unless its updater asks again. */
export const RESTART_HOLD_MS = 10 * 60_000;

export const RESTARTING_REFUSAL = "OpenMausBot is restarting to update. Send this again in a few minutes.";

/** Who restarts this server: Update all on a desktop app, or this desktop app's own quiet install. */
export type RestartBy = "update-all" | "quiet-install";

export interface RestartDecided {
  by: RestartBy;
  until: number;
}

export type RestartTake =
  | { held: true; until: number }
  | { held: false; busy: number }
  | { held: false; heldBy: RestartBy };

export interface RestartHold {
  /** Takes the hold when no work runs here, or renews it for the one that holds it. */
  take(by: RestartBy): RestartTake;
  /** The work running here that a restart would cut. */
  busy(): number;
  /** Lets the hold go when `by` holds it. */
  release(by: RestartBy): boolean;
  held(): boolean;
  refusal(): string | null;
  /** Throws the refusal while the hold is up. */
  assertTurns(): void;
  /** The one place a decided restart announces itself, once per hold: before any new turn is refused for it. */
  onRestart(listener: (restart: RestartDecided) => void): () => void;
}

export function createRestartHold({ busy, onReleased, now = Date.now, holdMs = RESTART_HOLD_MS, log = (line: string) => console.warn(line) }: {
  /** The work running here that a restart would cut: chats answering, turns being set up, rooms, routine runs. */
  busy(): number;
  onReleased?: () => void;
  now?: () => number;
  holdMs?: number;
  log?: (line: string) => void;
}): RestartHold {
  let hold: RestartDecided | null = null;
  const listeners = new Set<(restart: RestartDecided) => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    hold = null;
    clearTimeout(timer);
    timer = undefined;
    onReleased?.();
  };
  const arm = () => {
    if (!hold || !onReleased) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (current()) arm();
    }, Math.max(1, hold.until - now()));
    timer.unref?.();
  };
  const current = (): RestartDecided | null => {
    if (hold && now() >= hold.until) {
      log(`Restart hold: ${hold.by} did not restart this server in time; new turns start again.`);
      clear();
    }
    return hold;
  };

  return {
    take(by) {
      const held = current();
      if (held && held.by !== by) return { held: false, heldBy: held.by };
      if (held) {
        held.until = now() + holdMs;
        arm();
        return { held: true, until: held.until };
      }
      const running = busy();
      if (running > 0) return { held: false, busy: running };
      hold = { by, until: now() + holdMs };
      arm();
      for (const listener of listeners) {
        try { listener({ ...hold }); } catch (error) { log(`Restart hold: a listener failed (${error instanceof Error ? error.message : String(error)})`); }
      }
      return { held: true, until: hold.until };
    },
    busy,
    release(by) {
      if (current()?.by !== by) return false;
      clear();
      return true;
    },
    held: () => current() !== null,
    refusal: () => (current() ? RESTARTING_REFUSAL : null),
    assertTurns() {
      if (current()) throw Object.assign(new Error(RESTARTING_REFUSAL), { status: 409, code: "restarting" });
    },
    onRestart(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
