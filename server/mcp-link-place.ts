// Which servers keep a MausBot MCP link of their own, and who may read and change it there (routes/setup-import.ts).
import type { RequestAuth } from "./request-auth.ts";
import type { SetupImportRouteDeps } from "./routes/setup-import.ts";

/** The owner of a Cloud home: an admin session. Loopback is never the owner there: only processes on the machine (a bot's
 * shell) arrive that way. */
export function cloudOwnerSession(auth: RequestAuth): boolean {
  return auth.kind === "session" && auth.session.scopes.includes("admin");
}

/** The desktop app's own server keeps the link for the owner's own loopback, and goes quiet while a move freezes it. A
 * personal My Cloud keeps it for its owner's session, on its connected-apps service, and goes quiet the same way while it
 * runs frozen (an ended Cloud open only so its owner can take things home). A team's Cloud, a hosted server and
 * `openmausbot serve` keep none. */
export function mcpLinkPlace(place: {
  desktopManaged: boolean; cloudHome: boolean; cloudPersonal: boolean; hosted: boolean;
  hold(start: () => void, stop: () => void): void; brokerUrl(): string;
}): SetupImportRouteDeps["link"] {
  if (place.hosted) return undefined;
  if (place.desktopManaged && !place.cloudHome) return { owner: (auth) => auth.kind === "loopback" && auth.trust !== "service", hold: place.hold };
  if (place.cloudPersonal) return { owner: cloudOwnerSession, brokerUrl: place.brokerUrl, hold: place.hold };
  return undefined;
}
