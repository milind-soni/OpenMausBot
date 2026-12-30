// Which bots can use one MCP server, from the server's own row (server/host/mcp-bot-access-host.ts decides and saves).
//   GET  /api/mcp/servers/:name/bots        who is selected, who can really use it, and a fingerprint of that state
//   POST /api/mcp/servers/:name/bots        { mode: "all" | "selected" | "none", bots?, fingerprint }
//   POST /api/mcp/servers/:name/bots/undo   { token }: put back what the last change found, while nothing changed since
// Admin scope like every /api/mcp route; on a Team Cloud every bot the request changes must also be one the caller can edit.
import { parseMcpAccessRequest, type McpBotSelection } from "../../shared/mcp-bot-access.ts";
import type { McpAccessCaller, McpAccessFailure, McpBotAccess } from "../host/mcp-bot-access-host.ts";
import type { IncomingMessage } from "node:http";
import { fromPairedDevice, type RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface McpServerAccessRouteDeps {
  access: McpBotAccess;
  sessions: Pick<SessionRegistry, "isLive">;
  /** The desktop app owns this install: its own requests may widen while a bot is working. */
  desktopManaged: boolean;
  levelOf(auth: RequestAuth, botId: string): "none" | "view" | "chat" | "edit";
  record?(auth: RequestAuth, req: IncomingMessage, changes: ReadonlyArray<{ id: string; name: string; before: McpBotSelection; after: McpBotSelection }>): void;
}

export const PAIRED_DEVICE_ACCESS = "forbidden: a paired device may not choose which bots use a server; change it on the host computer";
const JSON_ONLY = "content-type must be application/json";
const SESSION_ENDED = "unauthorized: this session has expired or was revoked";

/** The caller as the access host sees it. Shared with the Add route, which saves a selection after the entry. */
export const mcpAccessVisible = (deps: Pick<McpServerAccessRouteDeps, "levelOf">, auth: RequestAuth) => (botId: string): boolean => deps.levelOf(auth, botId) !== "none";

export function mcpAccessCaller(deps: Pick<McpServerAccessRouteDeps, "levelOf" | "desktopManaged" | "record">, auth: RequestAuth, req: IncomingMessage): McpAccessCaller {
  return {
    editable: (botId) => deps.levelOf(auth, botId) === "edit",
    visible: mcpAccessVisible(deps, auth),
    scriptMustWait: auth.kind === "loopback" && !deps.desktopManaged && !hasBrowserOrigin(req.headers.origin),
    record: (changes) => deps.record?.(auth, req, changes),
  };
}

export const hasBrowserOrigin = (origin: unknown): boolean => typeof origin === "string" && origin.trim() !== "";

/** What a failed save says, with what was and was not written when it stopped part way. */
export function accessFailureBody(failure: McpAccessFailure): Record<string, unknown> {
  return {
    error: failure.error,
    ...(failure.code ? { code: failure.code } : {}),
    ...(failure.refusal && "bots" in failure.refusal ? { bots: failure.refusal.bots } : {}),
    ...(failure.written ? { written: failure.written } : {}),
    ...(failure.notWritten ? { notWritten: failure.notWritten } : {}),
    ...(failure.view ? { view: failure.view } : {}),
    ...(failure.undo ? { undo: failure.undo } : {}),
  };
}

export function createMcpServerAccessRoutes(deps: McpServerAccessRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = /^\/api\/mcp\/servers\/([a-z][a-z0-9_-]{0,31})\/bots(\/undo)?$/.exec(path);
    if (!match) return PASS;
    const [, name, undo] = match;
    const caller = mcpAccessCaller(deps, auth, req);

    if (method === "GET" && !undo) {
      const read = deps.access.read(name!, caller);
      return read.ok ? json(res, 200, read.value) : json(res, read.status, accessFailureBody(read));
    }
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    if (fromPairedDevice(req, auth)) return json(res, 403, { error: PAIRED_DEVICE_ACCESS });
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: JSON_ONLY });
    const body = await readBody(req);
    if (auth.kind === "session" && !deps.sessions.isLive(auth.session.id)) return json(res, 401, { error: SESSION_ENDED });

    if (undo) {
      const token = typeof body?.token === "string" ? body.token : "";
      if (!token) return json(res, 400, { error: "Send the token the last change returned." });
      const undone = deps.access.undo(name!, token, caller);
      return undone.ok ? json(res, 200, { ...undone.value.view, written: undone.value.written, gains: undone.value.gains, losses: undone.value.losses }) : json(res, undone.status, accessFailureBody(undone));
    }

    const parsed = parseMcpAccessRequest(body);
    if (!parsed.ok) return json(res, 400, { error: parsed.error });
    const applied = deps.access.apply(name!, parsed.value.request, parsed.value.fingerprint, caller);
    return applied.ok
      ? json(res, 200, { ...applied.value.view, written: applied.value.written, gains: applied.value.gains, losses: applied.value.losses, ...(applied.value.undo ? { undo: applied.value.undo } : {}) })
      : json(res, applied.status, accessFailureBody(applied));
  };
}
