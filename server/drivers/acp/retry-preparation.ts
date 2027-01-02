import type { AcpAskFinish } from "./turn-state.ts";

export interface AcpTurnOwner {
  stop(): void;
  interrupt(): void;
  stopped?(): boolean;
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
  #onStop?: () => void;

  constructor(active: Map<string, AcpTurnOwner>, threadId: string, turnId: string, cleanup: () => void, complete: (end: RetryEnd) => void) {
    this.#active = active; this.#threadId = threadId; this.turnId = turnId;
    this.#cleanup = cleanup; this.#complete = complete;
    active.set(threadId, this);
  }

  onStop(callback: (() => void) | undefined): void {
    this.#onStop = callback;
  }

  check(): void {
    if (this.#active.get(this.#threadId) !== this) throw new Error("turn stopped");
  }

  take(next: AcpTurnOwner): void {
    this.check();
    this.#onStop = undefined;
    this.#active.set(this.#threadId, next);
  }

  #end(end: RetryEnd): void {
    if (this.#active.get(this.#threadId) !== this) return;
    this.#active.delete(this.#threadId);
    const onStop = this.#onStop;
    this.#onStop = undefined;
    onStop?.();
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

export async function raceAbort<T>(work: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error("turn stopped");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("turn stopped"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const pending = Promise.resolve().then(() => work(signal));
  pending.catch(() => {});
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function runBeforeSpawn<T>(
  active: Map<string, AcpTurnOwner>,
  threadId: string,
  turnId: string,
  retry: AcpRetryPreparation | undefined,
  work: (signal: AbortSignal) => Promise<T>,
  onStopped: () => never,
): Promise<T> {
  const abort = new AbortController();
  let stopped = false;
  let owner: AcpTurnOwner | undefined;
  const cancel = () => { stopped = true; abort.abort(); };
  if (retry) {
    retry.check();
    retry.onStop(cancel);
  } else {
    if (active.has(threadId)) throw new Error("a turn is already running on this thread");
    owner = { stop: cancel, interrupt: cancel, turnId, asks: new Map() };
    active.set(threadId, owner);
  }
  try {
    const value = await raceAbort(work, abort.signal);
    if (stopped) onStopped();
    return value;
  } catch (error) {
    if (stopped) onStopped();
    throw error;
  } finally {
    if (retry) retry.onStop(undefined);
    if (owner && active.get(threadId) === owner) active.delete(threadId);
  }
}
