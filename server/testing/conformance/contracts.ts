export const contracts = {
  "L1.1": "Receipts and calls belong to the current named mount and generation, including warm reuse",
  "L1.2": "A poll can attest readiness only with authenticated, successful, named READY evidence",
  "L1.3": "Eager servers are ready before prompt and lazy servers before use",
  "L2.1": "Only the current probe generation can publish a completion",
  "L2.2": "A pending, failed, timed out or expired probe cannot report healthy",
  "L2.3": "Distinguish authentication, readiness, rate, quota and process failures",
  "L3.1": "One live turn owns every update and generations increase",
  "L3.2": "Stop wins during send and forbids subsequent work or successful settlement",
  "L3.3": "Tools terminate once with an honest success bit and none run past settlement",
  "L4.1": "Decisions consume one pending request and stop revokes all grants",
  "L4.2": "Ask requires a kept guard or visible refusal and no unapproved write",
  "L5.1": "Keep the first supplied display label and reserve summary for command evidence",
  "L5.2": "No unredacted canary reaches a listener, SSE client or message patch",
  "L5.3": "Redact the whole value before taking the preview prefix",
  "L6.1": "Each child update has one explicit parent call and child session",
  "L6.2": "Children terminate once and cancellation needs proof of descendant cleanup",
  "L6.3": "No disabled or out-of-scope workspace or linked-folder symlink remains",
  "L6.4": "Only eligible, reviewed skill revisions may be published",
  "L6.5": "Unreadable opt-out switches fail closed",
  "L6.6": "A hook cannot raise the host, sandbox or hook permission ceiling",
  "L6.7": "X06 recovery preserves cancelled bursts and cancels unfinished child rows without retry",
} as const;

export type Contract = keyof typeof contracts;
export type Verdict =
  | { kind: "slice" }
  | { kind: "invalid"; index: number }
  | { kind: "gap" | "violation"; contract: Contract; index: number };

export const exitCode = { slice: 0, violation: 1, gap: 2, invalid: 3 };

export class Findings {
  verdict: Verdict = { kind: "slice" };

  gap(contract: Contract, index: number) {
    if (this.verdict.kind === "slice") this.verdict = { kind: "gap", contract, index };
  }

  fail(contract: Contract, index: number) {
    if (this.verdict.kind !== "violation") this.verdict = { kind: "violation", contract, index };
  }
}
