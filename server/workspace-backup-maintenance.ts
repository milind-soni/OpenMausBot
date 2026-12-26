import { WORKSPACE_BUSY_CODE, type WorkspaceBusyReason } from "../shared/workspace-backup.ts";

type Hooks = {
  idle: () => boolean;
  /** What keeps it from being quiet, told with a refusal (server/workspace-busy.ts); none when `idle` holds. */
  reasons?: () => WorkspaceBusyReason[];
  /** A pause may need to wait for what it stops: channel handlers finish before the flush starts. */
  pause: () => void | Promise<void>; resume: () => void; flush: () => Promise<void>;
};

/** A refusal because the workspace is not quiet: the English older clients show, with a code and what it waits for. */
function busyRefusal(message: string, hooks: Hooks): Error {
  const reasons = hooks.reasons?.() ?? [];
  // Requests still being answered, or quiet again by the time it is asked: background work either way.
  return Object.assign(new Error(message), { status: 409, code: WORKSPACE_BUSY_CODE, reasons: reasons.length ? reasons : [{ kind: "background" }] });
}

/** A backup owns one quiet workspace. Never interrupt a turn to obtain it. */
export class WorkspaceBackupMaintenance {
  active = false;
  pendingRestore = false;
  private requests = 0;

  assertAvailable(): void {
    if (this.active) throw Object.assign(new Error(this.pendingRestore
      ? "A workspace restore is ready. Fully quit and reopen OpenMausBot (or restart the hosted server) to finish."
      : "A workspace backup is in progress. Try again when it finishes."), { status: 503 });
  }

  request(): () => void {
    this.assertAvailable();
    this.requests++;
    return () => { this.requests--; };
  }

  /** For a counted request that only waits: `wait` holds no backup or restore up, and one that began meanwhile refuses the
   * request afterwards as it refuses a new one. */
  async aside(wait: () => Promise<void>): Promise<void> {
    this.requests--;
    try {
      await wait();
    } finally {
      this.requests++;
    }
    this.assertAvailable();
  }

  async run<T>(work: () => Promise<T>, hooks: Hooks, keepLocked = false): Promise<T> {
    this.assertAvailable();
    if (this.requests || !hooks.idle()) throw busyRefusal("Wait for bot turns, approvals, sign-ins, and computer actions to finish before backing up or restoring.", hooks);
    this.active = true;
    let committed = false;
    try {
      await hooks.pause();
      await hooks.flush();
      if (!hooks.idle()) throw busyRefusal("The workspace is still finishing background work. Try again shortly.", hooks);
      const result = await work();
      committed = keepLocked;
      this.pendingRestore = keepLocked;
      return result;
    } finally {
      if (!committed) {
        this.active = false;
        hooks.resume();
      }
    }
  }
}
