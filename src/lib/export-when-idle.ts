/** How long the page waits for the workspace to be quiet before it gives up on an export. */
export const EXPORT_WAIT_MS = 30 * 60_000;
/** How often a waiting page looks again. */
export const EXPORT_WAIT_POLL_MS = 5_000;
/** After the gate found the workspace busy, how long before trying again: the next looks may say quiet before the gate
 * would (requests still being answered are not on them), and each try pauses the workspace's schedules for a moment. */
export const EXPORT_WAIT_RETRY_MS = 15_000;

/** `waiting`: armed, looking; `starting`: its export was asked for and has not ended; `gaveUp`: still busy at the limit. */
export type ExportWaitState = "off" | "waiting" | "starting" | "gaveUp";

/** An export the page starts once the workspace is quiet, while it stays open. It only asks for the export the person
 * would ask for: the server's gate still refuses one that would interrupt a turn, and that refusal sends it back to
 * waiting. One export at a time: it starts only from `waiting`, and leaves it before it asks. */
export function createExportWhenIdle(options: {
  now: () => number;
  /** Asks for the export; false when it could not (another is running), which ends the wait. */
  start: () => Promise<boolean>;
  changed: (state: ExportWaitState) => void;
  limitMs?: number;
}) {
  let state: ExportWaitState = "off";
  let deadline = 0;
  let notBefore = 0;
  const set = (next: ExportWaitState) => { if (state !== next) { state = next; options.changed(next); } };
  const late = () => options.now() >= deadline;
  return {
    get state() { return state; },
    arm() {
      if (state === "waiting" || state === "starting") return;
      deadline = options.now() + (options.limitMs ?? EXPORT_WAIT_MS);
      notBefore = 0;
      set("waiting");
    },
    cancel() { set("off"); },
    /** A fresh look at the workspace (`quiet`: nothing to wait for and no backup running). */
    seen(quiet: boolean) {
      if (state !== "waiting") return;
      if (late()) return set("gaveUp");
      if (!quiet || options.now() < notBefore) return;
      set("starting");
      void options.start().then((began) => { if (!began && state === "starting") set("off"); },
        () => { if (state === "starting") set("off"); });
    },
    /** How its export ended: `busy` when the gate found the workspace busy again, which goes back to waiting. */
    finished(outcome: "busy" | "done") {
      if (state !== "starting") return;
      if (outcome === "busy") notBefore = options.now() + EXPORT_WAIT_RETRY_MS;
      set(outcome === "busy" ? late() ? "gaveUp" : "waiting" : "off");
    },
  };
}

export type ExportWhenIdle = ReturnType<typeof createExportWhenIdle>;
