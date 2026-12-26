// Why a cloud computer did not wake, as one typed reason (WakeVerdict), whichever relay answered. A Cloud relay that knows
// them gives `wake: {reason, retry, newComputerHelps, retryAt?}` on every refused resume; an older one, or the provider
// itself with a person's own key, gives only a status and a code, read here by the same table the relay keeps
// (openmaus-cloud server/cloud-wake-reason.ts), so both answer alike. The app's own reasons say what a wait saw when
// nothing refused it: a computer that stayed stopping or asleep, a state it could not read, a computer that was gone.
//
// `retry`: `soon` (the same wait may ask again), `later` (back off, until `retryAt` when known), `never` (this computer as
// it is does not wake by asking again). `newComputerHelps`: the computer itself is the trouble, not the plan, the
// account or the service, which a new computer would meet too.
import type { WakeAnswer, WakeMiss } from "./boat-wake.ts";

export const RELAY_WAKE_REASONS = [
  "waking", "not_ready_yet", "cannot_wake", "snapshot_expired", "gone",
  "plan_hours", "plan_computers", "too_many_starts", "usage_unknown", "service_busy",
  "subscription_inactive", "unauthorized", "not_allowed", "no_machine", "provider_unavailable", "invalid_request", "unknown",
] as const;
/** The app's own: the wait saw no refusal. */
export const APP_WAKE_REASONS = ["still_stopping", "still_asleep", "state_unread", "broken"] as const;
export type WakeReason = (typeof RELAY_WAKE_REASONS)[number] | (typeof APP_WAKE_REASONS)[number];
/** `replace: "hold"`: the relay asks that no computer be replaced by itself now (an operator's switch, or many Clouds stuck at once). */
export interface WakeVerdict { reason: WakeReason; retry: "soon" | "later" | "never"; newComputerHelps: boolean; retryAt?: string; replace?: "hold" }

/** The provider's refusals of a resume that are about the computer itself. */
const PER_COMPUTER = new Set(["resume_failed", "snapshot_data_expired"]);
const RELAY = new Set<string>(RELAY_WAKE_REASONS);

const verdict = (reason: WakeReason, retry: WakeVerdict["retry"], newComputerHelps = false, retryAt?: unknown): WakeVerdict =>
  ({ reason, retry, newComputerHelps, ...(typeof retryAt === "string" && !Number.isNaN(Date.parse(retryAt)) ? { retryAt } : {}) });

/** The relay's own `wake` field, when it sent one this app knows. */
export function relayVerdict(value: unknown): WakeVerdict | null {
  const found = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (!found || typeof found.reason !== "string" || !RELAY.has(found.reason)) return null;
  const retry = found.retry === "soon" || found.retry === "later" || found.retry === "never" ? found.retry : "later";
  // The hold rides beside the reason, which stays true: a computer that is gone still gets a new one at its next use.
  const read = verdict(found.reason as WakeReason, retry, found.newComputerHelps === true, found.retryAt);
  return found.replace === "hold" ? { ...read, replace: "hold" } : read;
}

/** A refused answer's reason: the relay's `wake` when it sent one, else read from its status and code as the relay would. */
export function verdictOfAnswer(answer: WakeAnswer): WakeVerdict {
  const sent = relayVerdict(answer.wake);
  if (sent) return sent;
  const { status, code = "", reason = "" } = answer;
  if (status === undefined) return verdict("provider_unavailable", "later");
  if (status === 409) {
    if (answer.cannotWake) return verdict("cannot_wake", "never", PER_COMPUTER.has(code), answer.retryAt);
    if (code === "snapshot_data_expired") return verdict("snapshot_expired", "never", true);
    if (code === "resume_in_progress") return verdict("waking", "soon");
    return verdict("not_ready_yet", "soon");
  }
  if (status === 429) {
    if (code === "limit_reached" && reason === "hours_used") return verdict("plan_hours", "later", false, answer.resetsAt);
    if (code === "limit_reached" && reason === "at_once") return verdict("plan_computers", "later");
    if (code === "limit_reached") return verdict("too_many_starts", "later", false, answer.resetsAt);
    return verdict("service_busy", "later");
  }
  if (status === 503 && (code === "usage_unavailable" || reason === "usage_unavailable")) return verdict("usage_unknown", "later");
  if (status === 503 && code === "no_ready_machine") return verdict("no_machine", "soon");
  if (status === 402) return verdict("subscription_inactive", "never");
  if (status === 401) return verdict("unauthorized", "never");
  if (status === 403) return verdict("not_allowed", "never");
  // A request that timed out at the relay or the provider passes, like any failure on their side.
  if (status === 408) return verdict("provider_unavailable", "later");
  if (status === 404 || status === 410) return verdict("gone", "never", true);
  if (status >= 500) return verdict("provider_unavailable", "later");
  if (status >= 400) return verdict("invalid_request", "never");
  return verdict("unknown", "later");
}

/** What one wait that did not wake says, as a reason: its error, else the last resume's refusal when that settles it,
 * else the state it kept reading. A missing record is a computer not found when it was to be woken. */
export function verdictOfMiss(miss: WakeMiss | null): WakeVerdict {
  if (!miss) return verdict("gone", "never", true);
  if (miss.error) return verdictOfAnswer(miss.error);
  const resumed = miss.resume && !(miss.resume.status !== undefined && miss.resume.status < 300) ? verdictOfAnswer(miss.resume) : null;
  if (resumed && resumed.retry !== "soon") return resumed;
  // The relay holds replacements: whatever the wait saw, it says so.
  const hold = resumed?.replace === "hold" ? { replace: "hold" as const } : {};
  if (miss.state === null) return { ...verdict("state_unread", "later"), ...hold };
  if (miss.state === "error" || miss.state === "cancelled") return { ...verdict("broken", "never", true), ...hold };
  if (miss.state === "archiving") return { ...verdict("still_stopping", "later"), ...hold };
  return { ...verdict("still_asleep", "later"), ...hold };
}

/** One line for the operators' log. */
export const describeVerdict = (found: WakeVerdict): string =>
  `${found.reason} (retry ${found.retry}${found.retryAt ? ` after ${found.retryAt}` : ""}${found.newComputerHelps ? "; a new computer would help" : ""})`;
