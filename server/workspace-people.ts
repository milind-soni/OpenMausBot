// Who uses this server, and so whose lines and reactions are whose. A reaction's key is stored with it, so a key may
// never change while the same person keeps using the server: it depends only on the request and the server's settings,
// never on who else happens to be signed in or which links are open. Labels on other people's lines may come and go.
export interface WorkspacePeople {
  /** A team's Cloud, a hosted workspace's members, or an allow-list member: sharedMembership() in index.ts. */
  shared: boolean;
  /** More than one address may sign in: sharedSignIn() in admin-activity.ts. */
  signIn: boolean;
  /** Someone else has signed in: a device paired to chat only, or a guest. A code or link nobody redeemed is nobody yet. */
  others: boolean;
}

/** Several people use this server, so the chat names each one's lines for the others. */
export function isMultiPersonWorkspace(people: WorkspacePeople): boolean {
  return people.shared || people.signIn || people.others;
}

/** Who a request comes from. `owner` is the server's own person on another device: the Cloud's owner, or on a server of
 * one's own an admin device or one shared to their own devices. */
export type Requester =
  | { kind: "here" }
  | { kind: "service" }
  | { kind: "session"; key: string; name?: string; owner: boolean };

/** The id the viewer's own lines carry for the person at this computer, who has no session: no sender id is ever this. */
export const HERE_SPEAKER = "loopback";

/** Whose reactions a request is: "user" for the server's own person wherever they are, unless the server is a team's
 * (`team`: sharedMembership() or several sign-in addresses), where each session is its own person; anyone else keys
 * apart by their session's person key. */
export function workspaceReactor(requester: Requester, team: boolean): { by: string; name?: string } {
  if (requester.kind !== "session" || (requester.owner && !team)) return { by: "user" };
  const shown = requester.name?.trim();
  return { by: requester.key, ...(shown ? { name: shown } : {}) };
}

/** The sender id on the viewer's own lines, so the chat can name everyone else's; null where nobody else uses the server
 * (nothing is labelled) and for a bot's shell. */
export function speakerViewer(requester: Requester, multiPerson: boolean, team: boolean): string | null {
  if (requester.kind === "service") return null;
  if (requester.kind === "session" && workspaceReactor(requester, team).by !== "user") return requester.key;
  if (!multiPerson) return null;
  return requester.kind === "here" ? HERE_SPEAKER : requester.key;
}
