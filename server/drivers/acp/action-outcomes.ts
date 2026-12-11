export type ActionOutcome = "pending" | "approved" | "completed" | "validation_rejected" | "security_rejected" | "stale_catalog" | "user_denied" | "cancelled" | "backend_failure" | "unknown";
type Attempt = { outcome: ActionOutcome; local: boolean };
const terminal = (state: ActionOutcome) => state !== "pending" && state !== "approved";

/** ACP identities identify reported attempts only, not approval-to-MCP egress or logical corrections. */
export class ActionOutcomes {
  private readonly attempts = new Map<string, Attempt>();
  private unidentified = 0;
  private overflow = false;

  request(id: unknown): void {
    if (typeof id === "string" && this.attempts.has(id) && terminal(this.attempts.get(id)!.outcome)) {
      this.attempts.set(id, { outcome: "unknown", local: true }); return;
    }
    this.record(id, "pending");
  }

  record(id: unknown, outcome: ActionOutcome, local = false): void {
    if (typeof id !== "string" || !id || id.length > 256) { this.unidentified = Math.min(2000, this.unidentified + 1); return; }
    const prior = this.attempts.get(id);
    if (!prior && this.attempts.size >= 2000) { this.overflow = true; return; }
    if (prior?.local && !local) return;
    if (prior && terminal(prior.outcome)) {
      if (outcome === "pending" || outcome === "approved" || outcome === prior.outcome) return;
      if (!local || prior.local) { this.attempts.set(id, { outcome: "unknown", local: true }); return; }
    }
    this.attempts.set(id, { outcome, local });
  }

  update(update: { toolCallId?: unknown; status?: unknown; rawOutput?: any }, start: boolean): void {
    const status = update.rawOutput?.isError === true ? "failed" : update.status;
    const refusal = update.rawOutput?._meta?.["openmausbot/actionOutcome"];
    if (["validation_rejected", "security_rejected", "stale_catalog"].includes(refusal)) {
      this.record(update.toolCallId, "unknown"); return;
    }
    if (!start && status !== "completed" && status !== "failed") return;
    // An unrecognized late completion must not create a success in the current turn.
    if (!start && typeof update.toolCallId === "string" && !this.attempts.has(update.toolCallId)) {
      this.record(update.toolCallId, "unknown"); return;
    }
    this.record(update.toolCallId, status === "completed" ? "completed" : status === "failed" ? "backend_failure" : "pending");
  }

  summary(): { ok: boolean; message: string; stopReason: string } | undefined {
    if (!this.attempts.size && !this.unidentified && !this.overflow) return;
    const counts = new Map<ActionOutcome, number>();
    for (const { outcome } of this.attempts.values()) {
      const state = terminal(outcome) ? outcome : "unknown";
      counts.set(state, (counts.get(state) ?? 0) + 1);
    }
    if (this.unidentified || this.overflow) counts.set("unknown", (counts.get("unknown") ?? 0) + this.unidentified + Number(this.overflow));
    const count = (state: ActionOutcome) => counts.get(state) ?? 0;
    const failed = [...counts].some(([state, n]) => state !== "completed" && n > 0);
    const labels: Partial<Record<ActionOutcome, string>> = { completed: "reported completed", validation_rejected: "validation rejection (invalid format)", security_rejected: "security rejection (scope or identity)", stale_catalog: "rejected (stale catalog)", user_denied: "denied by you", cancelled: "cancelled", backend_failure: "reported failed (effects may be partial or unknown)", unknown: "outcome unknown" };
    const message = `Action outcomes: ${[...counts].map(([state, n]) => `${n} ${labels[state]}`).join("; ")}.`
      + (count("completed") && failed ? " Completed attempts are retained; correction of a rejected attempt is not established by transport identity." : "")
      + (failed ? " Failed or missing replies do not establish absence of effects. Check uncertain writes before retrying." : "");
    const stopReason = count("completed") && failed ? "partial_action_outcome" : count("unknown") ? "unknown_action_outcome"
      : count("validation_rejected") ? "invalid_discovered_action" : count("stale_catalog") ? "stale_catalog" : count("security_rejected") ? "security_rejected"
        : count("user_denied") ? "user_denied" : count("cancelled") ? "cancelled" : "action_failed";
    return { ok: !failed, message, stopReason };
  }
}
