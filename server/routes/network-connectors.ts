// /api/network-connectors: a Team Cloud's network connectors (server/network-connectors.ts). Its admins list, add and
// remove them; the connector program itself, which has no session, enrols with its one-time code and opens its link with
// its secret, before the sign-in gate. Off a Team Cloud the whole family is not found.
import type { IncomingMessage, ServerResponse } from "node:http";

import { CONNECTOR_SECRET_HEADER, readSites, type NetworkConnectorStore, type NetworkLinks } from "../network-connectors.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";
import type { Upgrades } from "./upgrades.ts";

const LINK = /^\/api\/network-connectors\/(nc_[\w-]{12})\/link$/;
const ONE = /^\/api\/network-connectors\/(nc_[\w-]{12})(?:\/(code))?$/;
export const NETWORK_CONNECTOR_SCRIPT_PATH = "/network-connector.mjs";
export const NETWORK_CONNECTOR_ENROL_PATH = "/api/network-connectors/enrol";

export interface NetworkConnectorRouteDeps {
  on: () => boolean;
  store: NetworkConnectorStore;
  links: NetworkLinks;
  upgrades: Upgrades;
  /** The connector program, as one file that runs on Node with nothing installed. */
  script: () => Promise<string>;
  /** This Cloud's address as the connector dials it. */
  origin: (req: IncomingMessage) => string;
  power: () => { sleeping(): boolean; sleepSignal(): AbortSignal } | null;
  actor: (ctx: RouteContext) => string;
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
};

async function smallJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4096) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

export function createNetworkConnectorRoutes(deps: NetworkConnectorRouteDeps) {
  deps.upgrades.route((path) => LINK.test(path));
  const command = (req: IncomingMessage, code: string) => {
    const origin = deps.origin(req);
    return { origin, code, download: `${origin}${NETWORK_CONNECTOR_SCRIPT_PATH}`, run: `node network-connector.mjs --cloud ${origin} --code ${code}` };
  };
  const view = (id: string) => {
    const connector = deps.store.get(id)!;
    const link = deps.links.status(id);
    return { id, name: connector.name, sites: connector.sites, enrolled: connector.secretHash !== null, createdAt: connector.createdAt,
      online: link.online, since: link.since, reaches: link.reaches, version: link.version };
  };

  /** The connector program's own requests, which carry no session: answered before the sign-in gate. */
  async function before({ req, res, path, method }: { req: IncomingMessage; res: ServerResponse; path: string; method: string }): Promise<boolean> {
    if (path !== NETWORK_CONNECTOR_SCRIPT_PATH && path !== NETWORK_CONNECTOR_ENROL_PATH && !LINK.test(path)) return false;
    if (!deps.on()) return false;
    if (path === NETWORK_CONNECTOR_SCRIPT_PATH && method === "GET") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "content-disposition": 'attachment; filename="network-connector.mjs"' })
        .end(await deps.script());
      return true;
    }
    if (path === NETWORK_CONNECTOR_ENROL_PATH && method === "POST") {
      const body = await smallJson(req);
      const enrolled = typeof body?.code === "string" ? deps.store.enrol(body.code) : null;
      if (!enrolled) { send(res, 403, { error: "That code is wrong, used or expired. Ask an admin for a new one." }); return true; }
      send(res, 200, { id: enrolled.connector.id, secret: enrolled.secret, name: enrolled.connector.name, sites: enrolled.connector.sites });
      return true;
    }
    const link = LINK.exec(path);
    if (link && method === "GET") {
      const connector = deps.store.verify(link[1]!, String(req.headers[CONNECTOR_SECRET_HEADER] ?? ""));
      if (!connector) { send(res, 401, { error: "This connector was removed or its secret is wrong." }); return true; }
      const pending = deps.upgrades.pending(req);
      if (!pending) { send(res, 426, { error: "WebSocket upgrade required" }); return true; }
      if (pending.socket.destroyed) return true;
      pending.release();
      deps.links.accept({ req, socket: pending.socket, head: pending.head }, connector.id, deps.power());
      res.detachSocket(pending.socket);
      return true;
    }
    send(res, 405, { error: "Method not allowed" });
    return true;
  }

  /** An admin's list, a new connector with its one-time code, a new code for a connector, and removing one. */
  const routes: RouteHandler = async (ctx) => {
    const { req, res, path, method, auth, json, readBody } = ctx;
    if (path !== "/api/network-connectors" && !ONE.test(path)) return PASS;
    if (!deps.on()) return PASS;
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Only the team's owner or an admin manages network connectors." });
    if (path === "/api/network-connectors" && method === "GET") return json(res, 200, { connectors: deps.store.list().map((connector) => view(connector.id)) });
    if (path === "/api/network-connectors" && method === "POST") {
      const body = JSON.parse((await readBody(req, 16_000)) || "{}") as { name?: unknown; sites?: unknown };
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
      if (!name) return json(res, 400, { error: "Name the connector, as its place: \"Head office\"." });
      const sites = readSites(Array.isArray(body.sites) ? body.sites : []);
      if ("bad" in sites) return json(res, 400, { error: sites.bad ? `"${sites.bad}" isn't a site: use name:port, like snipeit.corp:443.` : "List at least one site, like snipeit.corp:443." });
      const made = deps.store.create(name, sites.sites, deps.actor(ctx));
      return json(res, 201, { connector: view(made.connector.id), install: command(req, made.code) });
    }
    const one = ONE.exec(path);
    if (one && one[2] === "code" && method === "POST") {
      const code = deps.store.renew(one[1]!);
      if (!code) return json(res, 404, { error: "No such connector." });
      deps.links.drop(one[1]!);
      return json(res, 200, { connector: view(one[1]!), install: command(req, code) });
    }
    if (one && !one[2] && method === "DELETE") {
      deps.links.drop(one[1]!);
      return deps.store.remove(one[1]!) ? json(res, 200, { ok: true }) : json(res, 404, { error: "No such connector." });
    }
    return PASS;
  };

  return { before, routes };
}
