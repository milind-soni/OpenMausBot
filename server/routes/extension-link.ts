// MausBot's browser link: a ticket for MausBot's own session, then the WebSocket over which this place's bots use tabs in
// the person's Chrome. Checked in order: the place lends Chrome at all, the socket comes from MausBot, the ticket is
// live (the auth gate), and the ticket's installation is the session's.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { EXTENSION_LINK_PATH, EXTENSION_LINK_TICKET_PATH, type BrowserLinkHttpCode } from "../../shared/browser-link.ts";
import { isInstallation } from "../../shared/session-end.ts";
import type { LinkIdentity } from "../browser/extension/links.ts";
import { json, readBody } from "../harness/http.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { PASS, type RouteHandler } from "./table.ts";
import type { Upgrades } from "./upgrades.ts";

export interface ExtensionLinkRouteDeps {
  /** This place lends the person's Chrome to its bots at all: never a team Cloud or a hosted workspace. */
  placeAllows(): boolean;
  /** `chrome-extension://<id>` origins MausBot calls from. */
  extensionOrigins(): ReadonlySet<string>;
  /** This session's person may lend their Chrome here. */
  mayLink(session: SessionRecord): boolean;
  /** Whose Chrome a session's link is, as this place keys lenders. */
  person(session: SessionRecord): string;
  sessions: Pick<SessionRegistry, "issueTicket">;
  accept(upgrade: { req: IncomingMessage; socket: Socket; head: Buffer }, identity: LinkIdentity): void;
  upgrades: Upgrades;
}

const header = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
const refuse = (res: ServerResponse, status: number, code: BrowserLinkHttpCode, error: string) => void json(res, status, { code, error });
const NOT_HERE = "bots here can't use the person's Chrome";

export function createExtensionLinkRoutes(deps: ExtensionLinkRouteDeps) {
  deps.upgrades.route((path) => path === EXTENSION_LINK_PATH);

  /** Before the auth gate: a place that lends no Chrome answers 404, and only MausBot's origin opens the socket. */
  async function before(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (path !== EXTENSION_LINK_PATH && path !== EXTENSION_LINK_TICKET_PATH) return false;
    if (!deps.placeAllows()) { refuse(res, 404, "browser_link_not_here", NOT_HERE); return true; }
    if (path === EXTENSION_LINK_PATH) {
      const origin = header(req.headers.origin)?.toLowerCase();
      if (!origin || !deps.extensionOrigins().has(origin)) { refuse(res, 403, "browser_link_origin", "only MausBot, the Chrome extension, opens a browser link"); return true; }
    }
    return false;
  }

  const routes: RouteHandler = async ({ req, res, path, method, auth }) => {
    if (path === EXTENSION_LINK_TICKET_PATH) {
      if (method !== "POST") return PASS;
      if (auth.kind !== "session" || auth.via !== "bearer") return refuse(res, 403, "browser_link_bearer", "ask for a link ticket with MausBot's own session");
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return refuse(res, 415, "browser_link_bad_request", "send the installation as JSON (content-type: application/json)");
      const body = await readBody(req, 4_096).catch(() => null) as { installation?: unknown } | null;
      if (!body || !isInstallation(body.installation)) return refuse(res, 400, "browser_link_bad_request", "send this copy of MausBot's installation");
      if (auth.session.installation !== body.installation) return refuse(res, 403, "browser_link_wrong_installation", "this session belongs to another copy of MausBot");
      if (!deps.mayLink(auth.session)) return refuse(res, 404, "browser_link_not_here", NOT_HERE);
      return void json(res, 201, deps.sessions.issueTicket(auth.session.id, "extension-link", { installation: body.installation }));
    }
    if (path !== EXTENSION_LINK_PATH || method !== "GET") return PASS;
    const pending = deps.upgrades.pending(req);
    if (!pending) return void json(res, 426, { error: "WebSocket upgrade required" });
    if (auth.kind !== "session" || auth.via !== "ticket") return refuse(res, 401, "browser_link_ticket", "open the browser link with a link ticket");
    if (!auth.installation || auth.session.installation !== auth.installation) return refuse(res, 401, "browser_link_wrong_installation", "this ticket belongs to another copy of MausBot");
    if (!deps.mayLink(auth.session)) return refuse(res, 404, "browser_link_not_here", NOT_HERE);
    if (pending.socket.destroyed) return;
    pending.release();
    deps.accept({ req, socket: pending.socket, head: pending.head }, { sessionId: auth.session.id, person: deps.person(auth.session), installation: auth.installation });
    res.detachSocket(pending.socket);
  };

  return { before, routes };
}
