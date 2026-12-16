import { DATA_LIMITS } from "../../shared/data-surface.ts";
import { isSmallBox } from "../box-memory.ts";
import { DataFailure } from "./types.ts";

/** An open bot database as the budget sees it. */
export interface BudgetHolder {
  readonly botId: string;
  /** Open with no statement in flight: closing it interrupts nothing. */
  readonly idle: boolean;
  readonly lastUsed: number;
  shut(): Promise<{ closed: boolean }>;
}

/** DuckDB's share of a small box. One warm engine takes 250 to 450 MB and a browser 300 to 400 MB, so a third of a 2 GB
 * box keeps three instances at their small-box limit open beside them. */
export const SMALL_BOX_DUCKDB_SHARE = 1 / 3;

/** How many DuckDB instances may be open at once: unbounded on a normal machine, or where OMB_DUCKDB_MEMORY_LIMIT sizes
 * them by hand; on a small box as many as its share holds at `instanceBytes` each, at least one. */
export function instanceSlots(boxBytes: number, instanceBytes: number, env: NodeJS.ProcessEnv): number {
  if (!isSmallBox(boxBytes) || env.OMB_DUCKDB_MEMORY_LIMIT) return Infinity;
  return Math.max(1, Math.floor((boxBytes * SMALL_BOX_DUCKDB_SHARE) / instanceBytes));
}

export const BUDGET_WAIT_MS = DATA_LIMITS.sqlTimeoutMs;

/** Admits one opening at a time. A full budget closes the least recently used idle instance; with none idle it waits for
 * one to finish its statement, and refuses only when none has by the deadline. */
export class InstanceBudget {
  private readonly held = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly waiters = new Set<() => void>();
  private readonly slots: number;
  private readonly holder: (botId: string) => BudgetHolder | undefined;
  private readonly waitMs: number;

  constructor(slots: number, holder: (botId: string) => BudgetHolder | undefined, waitMs: number = BUDGET_WAIT_MS) {
    this.slots = slots;
    this.holder = holder;
    this.waitMs = waitMs;
  }

  get open(): number {
    return this.held.size;
  }

  admit(botId: string): Promise<void> {
    const deadline = Date.now() + this.waitMs;
    const turn = this.queue.then(() => this.admitNow(botId, deadline));
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  release(botId: string): void {
    this.held.delete(botId);
    this.settled();
  }

  /** An instance went idle or closed: an admission waiting for room looks again. */
  settled(): void {
    for (const wake of this.waiters) wake();
  }

  private async admitNow(botId: string, deadline: number): Promise<void> {
    const wontClose = new Set<string>();
    for (;;) {
      if (this.held.has(botId) || this.held.size < this.slots) {
        this.held.add(botId);
        return;
      }
      const idle = this.leastRecentlyUsedIdle(botId, wontClose);
      if (idle) {
        // shut() lets go of the instance synchronously, so no statement can start on it between the idle check and here.
        const shut = await idle.shut();
        if (!shut.closed) wontClose.add(idle.botId);
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new DataFailure({
          code: "engine_unavailable",
          message: `This computer has memory for ${this.slots} open bot database${this.slots === 1 ? "" : "s"}, and each one is still running a query.`,
          hint: "Try again in a minute, once one of those queries finishes.",
          retryable: true,
        });
      }
      await this.nextSettle(left);
    }
  }

  private leastRecentlyUsedIdle(requester: string, skip: ReadonlySet<string>): BudgetHolder | undefined {
    let pick: BudgetHolder | undefined;
    for (const botId of this.held) {
      if (botId === requester || skip.has(botId)) continue;
      const holder = this.holder(botId);
      if (holder?.idle && (!pick || holder.lastUsed < pick.lastUsed)) pick = holder;
    }
    return pick;
  }

  private nextSettle(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      timer.unref();
      this.waiters.add(wake);
    });
  }
}
