// Shared RBAC enforcement guards for sessions, routine requests, and bot-message routes.
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { isRestrictedRole, isValidRoleName, narrowRole } from "../roles.ts";
import { routineOf } from "../routine-list.ts";
import type { RoutineManager } from "../routines.ts";
import type { Scope } from "../sessions.ts";

/** Returns the RBAC role bound to a session auth context, or undefined for non-session / un-roled auth. */
export function sessionRoleOf(auth: RequestAuth): string | undefined {
  return auth.kind === "session" ? auth.session.role : undefined;
}

/** Returns `role` if it is a restricted (non-admin) RBAC role, otherwise undefined. */
export function restrictedRoleOf(role?: string): string | undefined {
  return isRestrictedRole(role) ? role : undefined;
}

/** Validates an optional pairing `role` and enforces that any non-admin role receives `["client"]` scope only. */
export function resolvePairingRoleScopes(
  rawRole: unknown,
  requestedScopes: readonly Scope[] | undefined,
  allScopes: readonly Scope[],
): { role?: string; scopes: Scope[] } {
  let role: string | undefined;
  if (rawRole !== undefined) {
    if (typeof rawRole !== "string" || !isValidRoleName(rawRole)) {
      throw new Error(`Invalid role name: ${String(rawRole)}`);
    }
    role = rawRole;
  }
  // Security invariant: any non-"admin" role is always non-admin ("client" only).
  const scopes: Scope[] = role && role !== "admin" ? ["client"] : (requestedScopes?.length ? [...new Set(requestedScopes)] : [...allScopes]);
  return { role, scopes };
}

/** Cancels open pairings and ends live sessions bound to `role`. Returns how many sessions ended. */
export function revokeRoleSessions<P extends { role?: string }, S extends { role?: string }>(
  role: string,
  pairings: P[],
  sessions: S[],
  apply: (nextPairings: P[], nextSessions: S[]) => void,
  end: (session: S) => void,
  persist: () => void,
): number {
  const nextPairings = pairings.filter((p) => p.role !== role);
  const ended = sessions.filter((s) => s.role === role);
  if (!ended.length) {
    apply(nextPairings, sessions);
    return 0;
  }
  apply(nextPairings, sessions.filter((s) => s.role !== role));
  for (const s of ended) end(s);
  persist();
  return ended.length;
}

/** Narrows a routine request's proposing role against the resolving caller's role; returns a 403 invalid result on conflict. */
export function narrowRoutineRequestRole(
  proposedByRole?: string,
  callerRole?: string,
): { ok: true; role?: string } | { ok: false; result: { claimed: true; state: "invalid"; error: string; status: 403 } } {
  const narrowed = narrowRole(proposedByRole, callerRole);
  if (!narrowed.ok) return { ok: false, result: { claimed: true, state: "invalid", error: narrowed.error, status: 403 } };
  return { ok: true, role: narrowed.role };
}

/** Ensures a routine created via a previously committed receipt carries `createdByRole` when resolved under a restricted role. */
export function stampReceiptCreatedByRole(
  routines: RoutineManager,
  receipt: { action: string; resultId: string },
  effectiveRole?: string,
): void {
  if (receipt.action !== "create" || !isRestrictedRole(effectiveRole)) return;
  const existing = routineOf(routines, receipt.resultId);
  if (existing && !existing.createdByRole) {
    routines.update(receipt.resultId, {}, undefined, { createdByRole: effectiveRole });
  }
}

/** Blocks a restricted role from modifying, deleting, or triggering a routine owned by another role or admin. */
export function checkRoutineRequestOwnership(
  action: string,
  effectiveRole: string | undefined,
  findExisting: () => { createdByRole?: string } | null | undefined,
): { claimed: true; state: "invalid"; error: string; status: 403 } | null {
  if (action === "create" || !isRestrictedRole(effectiveRole)) return null;
  const existing = findExisting();
  if (existing && existing.createdByRole !== effectiveRole) {
    return {
      claimed: true,
      state: "invalid",
      error: "Role-scoped sessions cannot modify, delete, or trigger routines owned by another role or admin.",
      status: 403,
    };
  }
  return null;
}

/** Rejects steering a running turn when caller, active turn, or any queued item belongs to a different RBAC role. */
export function checkCrossRoleSteer(
  auth: RequestAuth,
  activeRole: string | undefined,
  items: readonly { sessionRole?: string }[],
): string | null {
  const normCaller = restrictedRoleOf(sessionRoleOf(auth));
  const normActive = restrictedRoleOf(activeRole);
  if (
    normActive !== normCaller ||
    items.some((item) => restrictedRoleOf(item.sessionRole) !== normActive || restrictedRoleOf(item.sessionRole) !== normCaller)
  ) {
    return "Cannot steer a turn running under a different role.";
  }
  return null;
}

/** Rejects a restricted caller interrupting a routine run owned by another role or admin. */
export function checkRoutineRunInterrupt(
  auth: RequestAuth,
  routineRun: { routineId: string; sessionRole?: string },
  routines: Pick<RoutineManager, "listRoutines">,
): string | null {
  const callerRole = sessionRoleOf(auth);
  if (!isRestrictedRole(callerRole)) return null;
  const ownerRoutine = routines.listRoutines?.().find((candidate) => candidate.id === routineRun.routineId);
  const runRole = ownerRoutine?.createdByRole ?? routineRun.sessionRole;
  if (!runRole || runRole !== callerRole) {
    return "Cannot interrupt a routine run owned by another role.";
  }
  return null;
}

/** Rejects interrupting a busy group turn in a room hidden from the caller. */
export function checkHiddenRoomInterrupt(
  visible: Pick<VisibleSet, "group"> | undefined,
  groupId: string,
): string | null {
  if (visible && !visible.group(groupId)) return "cannot interrupt this turn";
  return null;
}
