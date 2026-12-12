import type { AcpAskFinish } from "./turn-state.ts";

export interface AcpTurnOwner {
  stop(): void;
  /** A compaction in place answers once it has settled; a turn's interrupt returns at once. */
  interrupt(): void | Promise<void>;
  turnId: string;
  asks: Map<string, AcpAskFinish>;
}

type RetryEnd = { ok: boolean; stopReason: string; message?: string; setup?: true; unsent?: true };

export class AcpRetryPreparation implements AcpTurnOwner {
  readonly asks = new Map<string, AcpAskFinish>();
  readonly turnId: string;
  readonly #active: Map<string, AcpTurnOwner>;
  readonly #threadId: string;
  readonly #cleanup: () => void;
  readonly #complete: (end: RetryEnd) => void;

  constructor(active: Map<string, AcpTurnOwner>, threadId: string, turnId: string, cleanup: () => void, complete: (end: RetryEnd) => void) {
    this.#active = active; this.#threadId = threadId; this.turnId = turnId;
    this.#cleanup = cleanup; this.#complete = complete;
    active.set(threadId, this);
  }

  check(): void {
    if (this.#active.get(this.#threadId) !== this) throw new Error("turn stopped");
  }

  take(next: AcpTurnOwner): void {
    this.check();
    this.#active.set(this.#threadId, next);
  }

  #end(end: RetryEnd): void {
    if (this.#active.get(this.#threadId) !== this) return;
    this.#active.delete(this.#threadId);
    this.#cleanup();
    this.#complete(end);
  }

  stop = (): void => this.#end({ ok: true, stopReason: "cancelled" });
  interrupt = this.stop;

  fail(error: unknown, stopReason = "rpc_error", flags: { setup?: true; unsent?: true } = {}): void {
    this.#end({ ok: false, stopReason, message: error instanceof Error ? error.message : String(error), ...flags });
  }

  async run(start: () => Promise<unknown>): Promise<void> {
    try { this.check(); await start(); } catch (error) { this.fail(error); }
  }
}
