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

/** Asks for `route` until the server says this session lacks the admin scope; from then on answers `refusedAnswer`
 * without asking again. */
export async function unlessRefused<T>(route: string, request: () => Promise<T>, refusedAnswer: T): Promise<T> {
  if (refused.has(route)) return refusedAnswer;
  try {
    return await request();
  } catch (cause) {
    if (!lacksAdminScope(cause)) throw cause;
    refused.add(route);
    return refusedAnswer;
  }
}

/** For a route only an owner or admin may ask for: anybody else's page answers `refusedAnswer` without asking. */
export async function asAdmin<T>(route: string, request: () => Promise<T>, refusedAnswer: T): Promise<T> {
  return await mayAskAsAdmin() ? unlessRefused(route, request, refusedAnswer) : refusedAnswer;
}
