import { z } from "zod";
import type { Proposal, Status } from "../../packages/mausbot-sdk/src/index.ts";
import type { Entry, Journal } from "./journal.ts";

export class PlatformError extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export function refuse(status: number, code: string): never {
  throw new PlatformError(status, code);
}

export const identifier = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,127}$/);
export const scopeFields = { subject: identifier, resource: identifier };
const version = z.string().min(1).max(128);
const time = z.number().int().positive();
const value = z.union([z.string().max(4000), z.number().finite(), z.boolean(), z.null()]);
export const proposalSchema = z.strictObject({
  ...scopeFields,
  action: z.strictObject({
    name: identifier,
    input: z.record(identifier.refine(k => !["__proto__", "constructor", "prototype"].includes(k)), value),
    version,
  }).refine(action => Buffer.byteLength(JSON.stringify(action)) <= 16384),
  expiresAt: time,
  wait: z.union([z.strictObject({ event: identifier }), z.strictObject({ until: time })]).optional(),
});

export function initialStatus(proposal: Proposal, now: number): Status {
  if (proposal.expiresAt <= now || proposal.expiresAt > now + 30 * 86400_000) refuse(400, "invalid_expiry");
  if (proposal.wait && "until" in proposal.wait) {
    if (proposal.wait.until >= proposal.expiresAt) refuse(400, "invalid_wait");
    if (proposal.wait.until <= now) return "review";
  }
  return proposal.wait ? "waiting" : "review";
}

export function dueStatus(entry: Entry, now: number): Status {
  const run = entry.run;
  if (run.kind !== "action" || !["waiting", "review", "approved"].includes(run.status)) return run.status;
  if (now >= run.expiresAt) return "expired";
  if (run.status === "waiting" && run.wait && "until" in run.wait && now >= run.wait.until) return "review";
  return run.status;
}

const decision = z.strictObject({ version, decision: z.enum(["approve", "reject"]) });
const claim = z.strictObject({ version });
const finish = z.strictObject({ outcome: z.enum(["completed", "failed"]), receipt: identifier });
export const signal = z.strictObject({ runId: z.string().uuid(), event: identifier });

export function advance(journal: Journal, installation: string, entry: Entry, command: string, body: unknown,
  key: () => string, now: number) {
  const { run } = entry;
  if (run.kind !== "action") refuse(409, "not_an_action");
  const update = (status: Status) => journal.update(installation, entry, status, now);
  switch (command) {
    case "signal": {
      const { event } = signal.parse(body);
      if (!run.wait || !("event" in run.wait) || event !== run.wait.event) refuse(409, "unexpected_event");
      if (entry.signalKey === key()) return;
      if (run.status !== "waiting") refuse(409, "not_waiting");
      entry.signalKey = key();
      update("review");
      return;
    }
    case "decision": {
      const request = decision.parse(body);
      if (request.version !== run.action.version) refuse(409, "stale_version");
      const status = request.decision === "approve" ? "approved" : "rejected";
      if (run.status === status) return;
      if (run.status !== "review") refuse(409, "not_in_review");
      run.decisionAt = now;
      update(status);
      return;
    }
    case "claim": {
      if (claim.parse(body).version !== run.action.version) refuse(409, "stale_version");
      if (entry.claimKey === key()) return;
      if (run.status !== "approved") refuse(409, "not_approved");
      entry.claimKey = key();
      update("executing");
      return;
    }
    case "finish": {
      const result = finish.parse(body);
      if (entry.claimKey !== key()) refuse(409, "wrong_claim");
      if (run.status === result.outcome && run.receipt === result.receipt) return;
      if (run.status !== "executing") refuse(409, "not_executing");
      run.receipt = result.receipt;
      update(result.outcome);
      return;
    }
    default: refuse(404, "not_found");
  }
}
