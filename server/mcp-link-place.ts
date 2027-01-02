// Which servers keep a MausBot MCP link of their own, and who may read and change it there (routes/setup-import.ts).
import type { RequestAuth } from "./request-auth.ts";
import type { SetupImportRouteDeps } from "./routes/setup-import.ts";

/** The owner of a Cloud home or a self-hosted server: an admin session. Loopback is never the owner there: only
 * processes on the machine (a bot's shell) arrive that way. */
export function cloudOwnerSession(auth: RequestAuth): boolean {
  return auth.kind === "session" && auth.session.scopes.includes("admin");
}

/** Whether a signed-in admin may manage this server's MausBot MCP link from its web UI. Self-hosted servers
 * (`openmausbot serve`, service installs, Docker) have no desktop app on the machine; the desktop app's own server stays
 * loopback-only, a personal My Cloud uses `cloudHome`, and a team Cloud or hosted server keeps none. */
export function webMcpLinkEnabled(place: { desktopManaged: boolean; cloudHome: boolean; hosted: boolean }): boolean {
  return !place.hosted && !place.cloudHome && !place.desktopManaged;
}

/** The desktop app's own server keeps the link for the owner's own loopback, and goes quiet while a move freezes it. A
 * personal My Cloud or a self-hosted server (`openmausbot serve`) keeps it for an admin session, on its connected-apps
 * service, and goes quiet the same way while it runs frozen (an ended Cloud open only so its owner can take things
 * home). A team's Cloud and a hosted server keep none. */
export function mcpLinkPlace(place: {
  desktopManaged: boolean; cloudHome: boolean; cloudPersonal: boolean; hosted: boolean;
  hold(start: () => void, stop: () => void): void; brokerUrl(): string;
}): SetupImportRouteDeps["link"] {
  if (place.hosted) return undefined;
  if (place.desktopManaged && !place.cloudHome) return { owner: (auth) => auth.kind === "loopback" && auth.trust !== "service", hold: place.hold };
  if (place.cloudPersonal || webMcpLinkEnabled(place)) return { owner: cloudOwnerSession, brokerUrl: place.brokerUrl, hold: place.hold };
  return undefined;
}
