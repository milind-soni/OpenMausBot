// PostgreSQL-backed registry store: bots and groups as control_plane_documents rows.
//
// This is an async counterpart to the synchronous JsonRegistry.  It loads both
// documents once at open() and keeps an in-memory cache for synchronous reads.
// Every write goes through ControlPlaneDb.putDocument and updates the cache
// only after the write succeeds.
//
// No JSON file reads or writes ever happen through this class.

import type { ControlPlaneDb } from "./control-plane-db.ts";
import { persistedBots, persistedGroups } from "./registry-store.ts";
import type { BotRecord, GroupRecord } from "./store.ts";

const BOTS_ROW = "bots";
const GROUPS_ROW = "groups";

// ---------------------------------------------------------------------------
// Per-instance later scheduler
// ---------------------------------------------------------------------------

const SAVE_LATER_MIN_MS = 50;
const SAVE_LATER_MAX_MS = 1_000;
const SAVE_LATER_COST_FACTOR = 10;
const SAVE_LATER_RETRIES = 5;

export class LaterScheduler {
  private pending = new Map<unknown, () => Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastWriteMs = 0;
  private failures = 0;
  private firstFailure: Error | undefined;
  private closed = false;

  /** Schedule a write for later.  Only one pending write per owner is kept.
   *  Throws if the scheduler is closed. */
  schedule(owner: unknown, write: () => Promise<void>): void {
    if (this.closed) throw new Error("LaterScheduler is closed");
    this.pending.set(owner, write);
    this.startTimer();
  }

  /** A write still waiting for this owner has nothing left to add. */
  supersede(owner: unknown): void {
    this.pending.delete(owner);
  }

  /** Number of pending later writes. */
  get size(): number {
    return this.pending.size;
  }

  /** The first failure since the last successful flush, if any. */
  get failure(): Error | undefined {
    return this.firstFailure;
  }

  /** Whether the scheduler is closed. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Flush all pending later writes now.  Catches all errors internally and
   *  retains the first failure.  Returns a promise that resolves when all
   *  writes have been attempted.
   *
   *  When `requeue` is false (used during drain/close), failed writes are NOT
   *  re-queued for retry. */
  async flush(requeue = true): Promise<void> {
    this.clearTimer();
    if (this.pending.size === 0) return;
    const entries = Array.from(this.pending.entries());
    for (const [owner, write] of entries) {
      if (this.pending.get(owner) !== write) continue;
      this.pending.delete(owner);
      try {
        await write();
      } catch (error) {
        if (!this.firstFailure) {
          this.firstFailure = error instanceof Error ? error : new Error(String(error));
        }
        if (requeue && !this.pending.has(owner)) {
          this.pending.set(owner, write);
        }
      }
    }
    this.lastWriteMs = performance.now() - this.lastWriteMs;
    this.failures = this.firstFailure ? this.failures + 1 : 0;
    if (requeue && this.pending.size > 0 && this.failures <= SAVE_LATER_RETRIES) {
      this.startTimer();
    }
  }

  /**
   * Drain all pending writes and return the first failure, if any.
   * The failure is consumed: the returned error is cleared so a subsequent
   * independent failure can be reported on the next drain.
   *
   * When `requeue` is true (used by settled), failed writes stay queued for
   * retry on the next flush/drain.  When false (used by close), they are
   * dropped after reporting.
   */
  async drain(requeue = false): Promise<Error | undefined> {
    await this.flush(requeue);
    const f = this.firstFailure;
    this.firstFailure = undefined;
    return f;
  }

  /** Close the scheduler: stop timers, prevent new schedules. */
  async close(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.flush(false);
  }

  private startTimer(): void {
    if (this.timer) return;
    const delay = Math.min(
      SAVE_LATER_MAX_MS,
      Math.max(SAVE_LATER_MIN_MS, this.lastWriteMs * SAVE_LATER_COST_FACTOR),
    );
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush().catch(() => {});
    }, delay);
    if (this.timer && typeof this.timer === "object" && "unref" in this.timer) {
      (this.timer as ReturnType<typeof setTimeout>).unref();
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// PgRegistry
// ---------------------------------------------------------------------------

export class PgRegistry {
  private bots: BotRecord[] = [];
  private groups: GroupRecord[] = [];
  private readonly laterScheduler = new LaterScheduler();
  private closed = false;

  // -- Async batch support ---------------------------------------------------

  private batchDepth = 0;
  /** Pending pass writes per owner kind ("bots" | "groups"). */
  private readonly pendingPass = new Map<string, () => Promise<void>>();

  /** Create and open a PgRegistry: loads both PG documents before returning. */
  static async open(db: ControlPlaneDb): Promise<PgRegistry> {
    const r = new PgRegistry();
    await r.reload(db);
    return r;
  }

  private async reload(db: ControlPlaneDb): Promise<void> {
    const [botsDoc, groupsDoc] = await Promise.all([
      db.getDocument(BOTS_ROW),
      db.getDocument(GROUPS_ROW),
    ]);
    this.bots = validateDocArray<BotRecord>(botsDoc, BOTS_ROW);
    this.groups = validateDocArray<GroupRecord>(groupsDoc, GROUPS_ROW);
  }

  // -- Synchronous cached reads (defensive clones) ---------------------------

  loadBots(): BotRecord[] {
    return structuredClone(this.bots);
  }

  loadGroups(): GroupRecord[] {
    return structuredClone(this.groups);
  }

  // -- Async writes -----------------------------------------------------------

  async writeBots(db: ControlPlaneDb, bots: readonly BotRecord[], _current: boolean): Promise<void> {
    if (this.closed) throw new Error("PgRegistry is closed");
    const doc = persistedBots(bots);
    await db.putDocument(BOTS_ROW, doc);
    // Cache the persisted projection (defensive clone), not the original records
    // which may carry busy/activity live fields.
    this.bots = structuredClone(doc) as BotRecord[];
  }

  async writeGroups(db: ControlPlaneDb, groups: readonly GroupRecord[]): Promise<void> {
    if (this.closed) throw new Error("PgRegistry is closed");
    const doc = persistedGroups(groups);
    await db.putDocument(GROUPS_ROW, doc);
    // Cache the persisted projection (defensive clone), not the original records
    // which may carry busyBotId/turnStartedAt live fields.
    this.groups = structuredClone(doc) as GroupRecord[];
  }

  // -- RegistryStore interface ------------------------------------------------

  /**
   * Upsert a thread change.  The `write` callback is the Store's own save of
   * the whole list; it is awaited.
   *
   * Durability:
   * - "now": write is called immediately and awaited.
   * - "pass": write is coalesced per owner kind inside an async batch(run),
   *   called immediately outside one.
   * - "later": write is scheduled on the per-instance later scheduler.
   *
   * Throws if the registry is closed.
   */
  async upsertThread(
    owner: { kind: "bot" | "group"; id: string },
    _threadId: string | undefined,
    durability: "now" | "pass" | "later",
    write: () => Promise<void>,
  ): Promise<void> {
    if (this.closed) throw new Error("PgRegistry is closed");

    if (durability === "now") {
      await write();
    } else if (durability === "pass") {
      if (this.batchDepth > 0) {
        const key = owner.kind === "bot" ? BOTS_ROW : GROUPS_ROW;
        this.pendingPass.set(key, write);
      } else {
        await write();
      }
    } else {
      // "later"
      const key = owner.kind === "bot" ? BOTS_ROW : GROUPS_ROW;
      this.laterScheduler.schedule(key, write);
    }
  }

  /** Delete an owner: awaits the write.  Throws if the registry is closed. */
  async deleteOwner(
    _owner: { kind: "bot" | "group"; id: string },
    write: () => Promise<void>,
  ): Promise<void> {
    if (this.closed) throw new Error("PgRegistry is closed");
    await write();
  }

  /**
   * changedInPlace is a no-op because PG writes whole supplied live lists.
   * The next write of the list will include whatever changed in place.
   */
  changedInPlace(_owner: { kind: "bot" | "group"; id: string }): void {
    // no-op
  }

  /**
   * Async batch: supports nested batches, returns run's result, flushes
   * pending pass writes before resolving, propagates write failures so
   * commitRegistryChangeAsync rolls back.
   */
  async batch<T>(run: () => Promise<T>): Promise<T> {
    this.batchDepth += 1;
    try {
      const result = await run();
      return result;
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0) {
        await this.flushPendingPass();
      }
    }
  }

  /**
   * Flush all pending pass writes.  Attempts every accepted write and throws
   * the first error afterward, so remaining writes are not dropped on first
   * failure.
   */
  private async flushPendingPass(): Promise<void> {
    if (this.pendingPass.size === 0) return;
    const entries = Array.from(this.pendingPass.entries());
    this.pendingPass.clear();
    const errors: Error[] = [];
    for (const [, write] of entries) {
      try {
        await write();
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (errors.length > 0) throw errors[0]!;
  }

  // -- Later scheduler access -------------------------------------------------

  /** The per-instance later scheduler. */
  get later(): LaterScheduler {
    return this.laterScheduler;
  }

  // -- Lifecycle --------------------------------------------------------------

  /**
   * Settle: drain all accepted pass and later work.  Attempts BOTH pass and
   * later drains, then rejects with the first failure if any writes failed.
   * The failure is consumed so later work can recover.
   *
   * Failed later writes stay queued for retry on a subsequent settled/flush.
   */
  async settled(): Promise<void> {
    let passFailure: Error | undefined;
    try {
      await this.flushPendingPass();
    } catch (error) {
      passFailure = error instanceof Error ? error : new Error(String(error));
    }
    const laterFailure = await this.laterScheduler.drain(true);
    if (passFailure) throw passFailure;
    if (laterFailure) throw laterFailure;
  }

  /**
   * Close: stop timers, drain accepted work, fence new writes.  Idempotent.
   * Drains both pass and later writes.  Sets closed even when either drain
   * fails, then throws laterFailure ?? passFailure.  After the failure is
   * reported, repeated close is harmless.
   *
   * Draining happens BEFORE setting the closed flag so that writes triggered
   * by the drain (e.g. a later write that calls writeBots) can still execute.
   * Failed later writes are dropped after reporting (not re-queued).
   */
  async close(): Promise<void> {
    if (this.closed) return;
    // Drain later scheduler first (it may have pending writes).
    // Do this before setting closed so writes can still execute.
    const laterFailure = await this.laterScheduler.drain(false);
    // Then drain pass writes
    let passFailure: Error | undefined;
    try {
      await this.flushPendingPass();
    } catch (error) {
      passFailure = error instanceof Error ? error : new Error(String(error));
    }
    // Now fence new writes
    this.closed = true;
    // Surface the first failure (later takes priority over pass)
    if (laterFailure) throw laterFailure;
    if (passFailure) throw passFailure;
  }

  /** Whether this registry is closed. */
  get isClosed(): boolean {
    return this.closed;
  }
}

function validateDocArray<T>(doc: unknown, row: string): T[] {
  if (doc === undefined) return [];
  if (!Array.isArray(doc)) {
    throw new Error(
      `PgRegistry: the stored "${row}" document is not an array (got ${typeof doc})`,
    );
  }
  return doc as T[];
}