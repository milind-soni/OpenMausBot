// The place's side of the browser link's operations: each op gets an id, a budget and a deadline, waits for its one
// result, and is cancelled when its budget runs out or its caller gives up.
import { randomBytes } from "node:crypto";

import {
  frame, LINK_LIMITS,
  type OpArgs, type OpCancel, type OpName, type OpRequest, type OpResult, type OtpNeeded, type OtpSupplied, type RefusalCode, type TabInfo,
} from "../../../shared/browser-link.ts";

export type OpOutcome =
  | { ok: true; value: unknown; tab?: TabInfo }
  | { ok: false; refusal: RefusalCode; message: string }
  | { ok: false; driverError: string }
  /** No answer: the budget ran out, the caller gave up, or the link closed. */
  | { ok: false; lost: "timeout" | "cancelled" | "closed" };

export interface OpSend<N extends OpName = OpName> {
  op: N;
  args: OpArgs[N];
  tab: { grant: string } | { new: true };
  botId: string;
  threadId: string;
  /** What is left of the place's own budget for this op, as dispatch's remaining(). */
  remainingMs: number;
  signal?: AbortSignal;
  /** fillLogin's emailed code: asked for mid-op, answered with otp-supplied. */
  otp?(): Promise<{ otp: string | null; miss?: string }>;
}

/** An op on its way to the extension. */
export interface SentOp extends Pick<OpSend, "op" | "tab" | "botId" | "threadId"> {
  /** The extension may still run it until then, also when the link closed and no cancel reaches it. */
  deadlineAt: number;
  outcome: Promise<OpOutcome>;
}

interface Pending {
  resolve(outcome: OpOutcome): void;
  timer: ReturnType<typeof setTimeout>;
  otp?: OpSend["otp"];
  botId: string;
  threadId: string;
  cleanup(): void;
}

/** How long the extension may spend on an op: the place's remaining budget less the time the place keeps to report. */
export function opBudget(remainingMs: number): number {
  return Math.max(0, Math.floor(remainingMs - LINK_LIMITS.linkAllowanceMs));
}

export class OpClient {
  readonly #send: (frame: OpRequest | OpCancel | OtpSupplied) => void;
  readonly #now: () => number;
  readonly #onSent: ((op: SentOp) => void) | undefined;
  readonly #pending = new Map<string, Pending>();
  #closed = false;

  /** `onSent` hears of each op that went out, before its caller hears the outcome. */
  constructor(send: (frame: OpRequest | OpCancel | OtpSupplied) => void, now: () => number = Date.now, onSent?: (op: SentOp) => void) {
    this.#send = send;
    this.#now = now;
    this.#onSent = onSent;
  }

  get size(): number {
    return this.#pending.size;
  }

  /** The bot and conversation of each op still waiting. */
  waiting(): Array<{ botId: string; threadId: string }> {
    return [...this.#pending.values()].map(({ botId, threadId }) => ({ botId, threadId }));
  }

  request<N extends OpName>(input: OpSend<N>): Promise<OpOutcome> {
    if (this.#closed) return Promise.resolve({ ok: false, lost: "closed" });
    if (input.signal?.aborted) return Promise.resolve({ ok: false, lost: "cancelled" });
    const budgetMs = opBudget(input.remainingMs);
    if (budgetMs <= 0) return Promise.resolve({ ok: false, refusal: "expired-deadline", message: "" });
    const opId = `op_${randomBytes(12).toString("base64url")}`;
    const deadlineAt = this.#now() + budgetMs;
    const outcome = new Promise<OpOutcome>((resolve) => {
      const finish = (outcome: OpOutcome) => {
        const pending = this.#pending.get(opId);
        if (!pending) return;
        this.#pending.delete(opId);
        pending.cleanup();
        resolve(outcome);
      };
      const giveUp = (lost: "timeout" | "cancelled") => {
        if (!this.#pending.has(opId)) return;
        this.#sendSafely(frame<OpCancel>({ t: "cancel", opId }));
        finish({ ok: false, lost });
      };
      const timer = setTimeout(() => giveUp("timeout"), budgetMs + LINK_LIMITS.linkAllowanceMs);
      timer.unref?.();
      const onAbort = () => giveUp("cancelled");
      input.signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(opId, {
        resolve: finish, timer, otp: input.otp, botId: input.botId, threadId: input.threadId,
        cleanup: () => { clearTimeout(timer); input.signal?.removeEventListener("abort", onAbort); },
      });
      const sent = this.#sendSafely(frame<OpRequest>({
        t: "op", opId, tab: input.tab, botId: input.botId, threadId: input.threadId, op: input.op, args: input.args, deadlineAt, budgetMs,
      }));
      if (!sent) finish({ ok: false, lost: "closed" });
    });
    if (this.#pending.has(opId)) this.#onSent?.({ op: input.op, tab: input.tab, botId: input.botId, threadId: input.threadId, deadlineAt, outcome });
    return outcome;
  }

  /** One result frame; a result for no waiting op is ignored. */
  receive(result: OpResult): void {
    const pending = this.#pending.get(result.opId);
    if (!pending) return;
    if (result.ok) pending.resolve({ ok: true, value: result.value, ...(result.tab ? { tab: result.tab } : {}) });
    else if ("refusal" in result) pending.resolve({ ok: false, refusal: result.refusal, message: result.message });
    else pending.resolve({ ok: false, driverError: result.driverError });
  }

  /** The extension asks for fillLogin's emailed code: answered once, `otp: null` with why when there is none. */
  async otpNeeded(asked: OtpNeeded): Promise<void> {
    const pending = this.#pending.get(asked.opId);
    if (!pending) return;
    let answer: { otp: string | null; miss?: string };
    try {
      answer = pending.otp ? await pending.otp() : { otp: null };
    } catch {
      answer = { otp: null };
    }
    if (!this.#pending.has(asked.opId)) return;
    this.#sendSafely(frame<OtpSupplied>({ t: "otp-supplied", opId: asked.opId, otp: answer.otp, ...(answer.miss ? { miss: answer.miss } : {}) }));
  }

  /** The link closed: every waiting op is answered `closed`. */
  close(): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.resolve({ ok: false, lost: "closed" });
  }

  #sendSafely(frame: OpRequest | OpCancel | OtpSupplied): boolean {
    try {
      this.#send(frame);
      return true;
    } catch {
      return false;
    }
  }
}
