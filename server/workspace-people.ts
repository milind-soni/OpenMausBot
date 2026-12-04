// Who may use this server, and so whether each person's lines and reactions are their own. Wider than
// sharedMembership() (index.ts), which decides whether a workspace counts as a team for its own features: a device
// paired to chat only, a live guest link or a second admin is another person too.
export interface WorkspacePeople {
  /** A team's Cloud, a hosted workspace's members, or an allow-list member: sharedMembership() in index.ts. */
  shared: boolean;
  /** More than one address may sign in: sharedSignIn() in admin-activity.ts. */
  signIn: boolean;
  /** A session or an open pairing code with no admin scope: a device paired to chat only. */
  chatOnly: boolean;
  /** A link opened for someone else is still live. */
  guests: boolean;
}

/** Several people use this server, so each one's lines and reactions are their own. */
export function isMultiPersonWorkspace(people: WorkspacePeople): boolean {
  return people.shared || people.signIn || people.chatOnly || people.guests;
}

/** The key the person at this computer reacts with where several people use the server: no session names them, and a
 * paired phone's own key must never stand for theirs. */
export const LOOPBACK_REACTOR = "loopback";

/** Whose reactions a request is: "user" where one person uses the server, else `key` (a session's person key, or
 * LOOPBACK_REACTOR for the person at this computer). `name` is how others see them, when known. */
export function workspaceReactor(multiPerson: boolean, key: string, name?: string): { by: string; name?: string } {
  if (!multiPerson) return { by: "user" };
  const shown = name?.trim();
  return { by: key, ...(shown ? { name: shown } : {}) };
}
