// The connected apps a routine works with: those that are signed out, and the account it goes on with when the person
// signs in to such an app again, which makes another account.
import type { RoutineCheckAccounts, RoutineSignedOutApp } from "../shared/routines.ts";
import type { Routine } from "./routines.ts";

export type SignedOutApp = Omit<RoutineSignedOutApp, "at">;

/** What decides which apps a routine needs. */
const NEEDS_APPS_FOR = ["prompt", "target", "botId", "botIds", "checks", "accounts", "script"] as const;
type Work = Partial<Pick<Routine, (typeof NEEDS_APPS_FOR)[number]>>;
/** Whether a change to a routine may change which apps it needs. */
export const needsOtherApps = (before: Work, after: Work): boolean => NEEDS_APPS_FOR.some((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));

/** Notes an app that is signed out and that a routine can't do its work without. The same app again keeps since when.
 * Gives back the routines this changed. */
export function markSignedOut(routines: readonly Routine[], routineId: string, app: SignedOutApp, now: number): Routine[] {
  const routine = routines.find((candidate) => candidate.id === routineId);
  const marks = routine?.signedOut ?? [];
  const before = marks.find((one) => one.app === app.app);
  if (!routine || (before?.name === app.name && before.account === app.account)) return [];
  const mark = { ...app, at: before?.at ?? now };
  routine.signedOut = before ? marks.map((one) => (one === before ? mark : one)) : [...marks, mark];
  return [routine];
}

/** A routine waits for an app no longer. `works`: the app works for it again, so what its checks could not read asks
 * nothing of the person any more. Gives back the routines this changed. */
export function clearSignedOut(routines: readonly Routine[], routineId: string, app: string, works: boolean): Routine[] {
  const routine = routines.find((candidate) => candidate.id === routineId);
  const left = routine?.signedOut?.filter((one) => one.app !== app);
  if (!routine || !left || left.length === routine.signedOut!.length) return [];
  if (left.length) {
    routine.signedOut = left;
    return [routine];
  }
  delete routine.signedOut;
  if (works) {
    delete routine.checkTrouble;
    delete routine.checkTroubleCode;
  }
  return [routine];
}

/** The routines set up to read this account of an app. */
export const readingAs = (routines: readonly Routine[], app: string, account: string): Routine[] =>
  routines.filter((routine) => routine.accounts?.[app as keyof RoutineCheckAccounts] === account);

/** The routines set up to read account `from` of an app read `to` in its place. Gives back those this changed. */
export function replaceAccount(routines: readonly Routine[], app: string, from: string, to: string): Routine[] {
  const changed = readingAs(routines, app, from);
  for (const routine of changed) routine.accounts = { ...routine.accounts, [app]: to };
  return changed;
}
