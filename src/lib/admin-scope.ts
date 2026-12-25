import { currentTeamPeople } from "@/state/team-people";
import { readSharedSessionState } from "./shared-session";

const refused = new Set<string>();

export function lacksAdminScope(cause: unknown): boolean {
  const error = Object(cause) as { status?: unknown; message?: unknown };
  return error.status === 403 && typeof error.message === "string" && error.message.includes("lacks the admin scope");
}

/** False only when the session says this person is not an owner or admin; everything else is for the server to answer. */
export async function mayAskAsAdmin(): Promise<boolean> {
  const state = await readSharedSessionState().catch(() => null);
  return state?.kind !== "session" || state.scopes.includes("admin");
}

/** Asks for `route` until the server says this session lacks the admin scope; from then on, and for a team's member from
 * the start, answers `refusedAnswer` without asking. */
export async function unlessRefused<T>(route: string, request: () => Promise<T>, refusedAnswer: T): Promise<T> {
  if (refused.has(route) || currentTeamPeople()?.admin === false) return refusedAnswer;
  try {
    return await request();
  } catch (cause) {
    if (!lacksAdminScope(cause)) throw cause;
    refused.add(route);
    return refusedAnswer;
  }
}
