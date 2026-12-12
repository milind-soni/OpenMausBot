import type { ConnectorCall } from "../shared/outbound.ts";

function draftKey(call: ConnectorCall): string | null {
  if (call.slug !== "GMAIL_CREATE_EMAIL_DRAFT") return null;
  const args = call.arguments as Record<string, unknown> | undefined;
  const thread = args && typeof args.thread_id === "string" ? args.thread_id : "";
  return thread ? JSON.stringify([args?.user_id ?? "me", thread]) : null;
}

/** Gives back what a request reserved when the service answered that it no longer knows the request's transport (a 404
 * on a transport id): that answer means nothing was performed, and the bridge asks again on a fresh transport. Any
 * other failure is uncertain and keeps its reservation. Only a request that passed reserveGmailDrafts is dispatched,
 * so the keys given back are that request's own. */
export function releaseGmailDrafts(calls: readonly ConnectorCall[], reserved: Set<string> | undefined): void {
  for (const call of calls) {
    const key = draftKey(call);
    if (key) reserved?.delete(key);
  }
}

// Security invariant: reserve before dispatch, including concurrent batches and uncertain upstream failures.
export function reserveGmailDrafts(calls: readonly ConnectorCall[], reserved: Set<string>): string | null {
  const keys: string[] = [];
  for (const call of calls) {
    const key = draftKey(call);
    if (!key) continue;
    if (reserved.has(key) || keys.includes(key)) return "Draft creation for this Gmail thread was already attempted in this request. Read the existing drafts and update the intended draft by ID; do not create another, including after a timeout.";
    keys.push(key);
  }
  for (const key of keys) reserved.add(key);
  return null;
}
