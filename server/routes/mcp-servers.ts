import { userError, userErrorFields } from "../user-errors.ts";
import { hostedWorkspaceConfiguration } from "../enterprise.ts";
import { runsElsewhere, type McpConfig, type McpConfigDeps, type McpConfigResult } from "../host/mcp-config.ts";
import { McpOAuthError, McpSignInError, mcpCallbackOrigin } from "../mcp-oauth.ts";
import { isRemoteMcpServer, mcpServerBody, mcpServerNotFound, mcpServerServes, parseMcpServerMutation, parseMcpServersImport, parseStoredMcpServer, type StoredMcpServer, type StoredRemoteMcpServer } from "../mcp-registry.ts";
import { createLongTests } from "../mcp-long-test.ts";
import type { McpProbeResult } from "../mcp-probe.ts";
import { startCheckTimeout } from "../mcp-start-time.ts";
import { isVaultItemId } from "../vault/mcp-keys.ts";
import { personKey } from "../person-key.ts";
import { mcpSelectionAllows, mcpServerOnForBot, parseMcpAccessRequest, usesFixedMcpList } from "../../shared/mcp-bot-access.ts";
import { toolBudgetOf } from "../tool-budgets.ts";
import { fromPairedDevice, isLoopbackHost, isProxied, provesSameOrigin, requestOrigin, type RequestAuth } from "../request-auth.ts";
import { createGoogleRoutes } from "./google-mcp.ts";
import { PASS, type RouteHandler } from "./table.ts";
import type { json } from "../harness/http.ts";
import { sessionMember } from "./team-phone.ts";
import type { McpBotAccess } from "../host/mcp-bot-access-host.ts";
import { accessFailureBody, mcpAccessCaller, mcpAccessVisible, PAIRED_DEVICE_ACCESS, type McpServerAccessRouteDeps } from "./mcp-server-access.ts";

type ListedMcpServer = { name: string; enabled: boolean; bot?: string; optIn?: true; offFor?: readonly string[] };

// Security: built field by field, never spread. The settings list carries commands, arguments and addresses that can
// hold secrets, so phones get this, or pairedDeviceList, instead.
function botMcpServers(listed: readonly ListedMcpServer[], bot: { id: string; mcpServers?: readonly string[] | null; mcpOptIns?: readonly string[] | null }) {
  return listed.filter((server) => mcpServerServes(server, bot.id)).map((server) => ({
    name: server.name,
    // The phone app (its bot settings, December 2026) starts a bot's own list from every server that is `enabled` here.
    enabled: server.enabled && (usesFixedMcpList(bot) || mcpSelectionAllows(bot, server)),
    on: mcpServerOnForBot(bot, server),
    ...(server.optIn ? { optIn: true as const } : {}),
    ...(server.offFor?.includes(bot.id) ? { offFor: true as const } : {}),
  }));
}

/** Security: what a paired phone gets of the settings list. The rest (a command, its arguments, header names and an
 * address's path and query) can hold keys, so it is built field by field, never spread. A test's answer comes without what
 * the server printed. */
function pairedDeviceList(body: object): object {
  const { servers, output: _output, ...rest } = body as { servers?: unknown; output?: unknown };
  if (!Array.isArray(servers)) return rest;
  return {
    servers: servers.map((server: { name: string; enabled: boolean; url?: string; auth?: string }) => ({
      name: server.name,
      enabled: server.enabled,
      ...(typeof server.url === "string" ? { url: new URL(server.url).origin } : {}),
      ...(server.auth ? { auth: server.auth } : {}),
    })),
  };
}

const PAIRED_DEVICE_COMMAND = "Add a server that runs a program on your computer itself.";
const PAIRED_DEVICE_NEW_URL = "Type the server's full address, its headers and its client secret again.";

/** Every header and client secret the server will send came typed in this body, none a saved value or a Vault pointer. */
function typedAgain(fields: Record<string, unknown>, server: { headers?: Record<string, string>; oauth?: { clientSecret?: string } }): boolean {
  const typed = (value: unknown, saved: string) => typeof value === "string" && value === saved && !value.startsWith("vault:");
  const headers = (fields.headers ?? {}) as Record<string, unknown>;
  const oauth = (fields.oauth ?? {}) as Record<string, unknown>;
  return Object.entries(server.headers ?? {}).every(([key, value]) => typed(headers[key], value)) && (server.oauth?.clientSecret === undefined || typed(oauth.clientSecret, server.oauth.clientSecret));
}

const STILL_STARTING = "It is still starting. The first start downloads it, which can take up to two minutes. Test it again in a moment.";

/** A phone is shown only a server's origin, so an edit without the rest would silently drop what the person never saw. */
function dropsUnseen(before: StoredRemoteMcpServer, after: StoredRemoteMcpServer): boolean {
  const from = new URL(before.url), to = new URL(after.url);
  return (Object.keys(before.headers ?? {}).length > 0 && Object.keys(after.headers ?? {}).length === 0)
    || (before.oauth?.clientSecret !== undefined && after.oauth?.clientSecret === undefined)
    || (from.origin === to.origin && to.pathname + to.search === "/" && from.pathname + from.search !== "/");
}

/** The Vault items a server arriving in a move may read its `vault:<id>` keys from.
 * Security: only where whoever may change servers owns every Vault item; on a Team Cloud or a hosted workspace an admin
 * could otherwise point a server of theirs at a member's saved secret. */
const vaultKeysOf = (body: unknown, ownsVault: boolean): string[] | undefined => {
  const keys = (body as { vaultKeys?: unknown } | null)?.vaultKeys;
  return ownsVault && Array.isArray(keys) ? keys.filter(isVaultItemId) : undefined;
};

export interface McpServerRouteDeps extends Pick<McpConfigDeps, "cfg" | "sessions" | "mcpOAuth" | "teamConnections" | "cloudHome" | "fallbackPublicUrl" | "savedCustomDomain" | "appCatalog"> {
  config: McpConfig;
  bot(id: string): { id: string; mcpServers?: readonly string[] | null; mcpOptIns?: readonly string[] | null } | null;
  /** Secrets as booleans, sign-in state attached. */
  mcpServerResponse(): { servers: readonly ListedMcpServer[] };
  /** Whose lent computers this request may test a server on; null: nobody's. */
  lender?(auth: RequestAuth): string | null;
  /** A server the person adds that needs their own computer, marked as running on the one of theirs lent now. */
  place?(server: StoredMcpServer, auth: RequestAuth): Promise<{ ok: true; server: StoredMcpServer } | { ok: false; error: string }>;
  /** Whoever may change servers here owns every Vault item (not a Team Cloud or a hosted workspace), so a server arriving
   * in a move may be given the items its `vault:<id>` keys name. */
  ownsVault?(): boolean;
  /** Which bots a server is for: a server added with a choice of bots is saved with it, and removing one clears its grants. */
  access?: Pick<McpBotAccess, "check" | "apply" | "read" | "summary"> & Pick<McpServerAccessRouteDeps, "levelOf" | "desktopManaged" | "record">;
  /** A Team Cloud, where the Google card is not offered (shared/google-mcp.ts). */
  teamCloud?: boolean;
  /** Who added a server and what Test found, for the team's connections (server/host/connection-health-host.ts). */
  connectionHealth?: {
    added(kind: "mcp", name: string, email: string | null): void;
    removed(kind: "mcp", name: string): void;
    tested(name: string, result: McpProbeResult): Promise<void>;
  };
}

export function createMcpServerRoutes(deps: McpServerRouteDeps): RouteHandler {
  /** Whose sign-in to a `person` server a request makes and sees: the asking member's own. Null: the one every bot uses. */
  const ownSignIn = (auth: RequestAuth, name: string) => {
    const member = auth.kind === "session" && deps.teamConnections.personMcp().includes(name) ? sessionMember(auth.session)?.member : undefined;
    const person = member && personKey({ id: "", email: member.email });
    return person ? { person, email: member.email, oauth: deps.teamConnections.people.oauth(person) } : null;
  };
  const authFor = (auth: RequestAuth, server: { name: string; url?: unknown; auth?: string }): { auth?: string } => {
    const { url } = server, own = typeof url === "string" ? ownSignIn(auth, server.name) : null;
    if (!own || typeof url !== "string") return {};
    const state = own.oauth.authState(server.name, url);
    if (state === "signed-in") return { auth: state };
    const key = deps.teamConnections.people.key(own.person, server.name, url) !== null;
    return { auth: !key && (server.auth || state === "needs-sign-in") ? "needs-sign-in" : undefined };
  };
  const withServerDetails = <T,>(body: T, auth: RequestAuth): T => {
    const visible = deps.access ? mcpAccessVisible(deps.access, auth) : undefined;
    const hasApps = deps.appCatalog?.hasApps;
    const servers = (body as { servers?: unknown }).servers;
    if (!Array.isArray(servers)) return body;
    const personal = deps.teamConnections.personMcp();
    return {
      ...body,
      servers: servers.map((server: { name?: unknown }) => {
        const known = typeof server?.name === "string" ? hasApps?.(server.name) : undefined;
        const botAccess = typeof server?.name === "string" ? deps.access?.summary(server.name, { visible }) : null;
        return { ...server, ...(typeof server.name === "string" ? authFor(auth, server as { name: string }) : {}), scope: typeof server.name === "string" && personal.includes(server.name) ? "person" : "team",
          ...(known === undefined ? {} : { hasApps: known }), ...(botAccess ? { botAccess } : {}) };
      }),
    };
  };
  const {
    cfg, sessions, mcpOAuth, cloudHome: CLOUD_HOME, fallbackPublicUrl: FALLBACK_PUBLIC_URL,
    mcpServerResponse, savedCustomDomain, config,
  } = deps;
  const ownsVault = () => deps.ownsVault?.() === true;
  const answer = (res: Parameters<typeof json>[0], send: typeof json, result: McpConfigResult, list: (body: object) => object) => "body" in result
    ? send(res, result.status, list(result.body))
    : send(res, result.status, { error: result.error, ...userErrorFields(result), ...(result.code ? { code: result.code } : {}) });
  // The Google card's own routes: its services are entries on this list, written through the same config.
  const google = createGoogleRoutes({ servers: () => cfg.mcpServers, config, mcpOAuth, teamCloud: deps.teamCloud === true });
  const longTest = createLongTests<McpConfigResult>();
  /** What a test that may download its server first runs, or null for one that answers within a request. */
  const downloads = (name: string): string | null => {
    const parsed = parseStoredMcpServer(name, cfg.mcpServers?.[name]);
    if (!parsed.ok || isRemoteMcpServer(parsed.server) || parsed.server.runsOn || !startCheckTimeout(parsed.server)) return null;
    return JSON.stringify([name, { ...parsed.server, enabled: false }]);
  };
  return async (context) => {
    const { req, res, path, method, auth, json, readBody } = context;
    if (path.startsWith("/api/mcp/google")) return google(context);
    const pairedDevice = fromPairedDevice(req, auth);
    const list: (body: object) => object = pairedDevice ? pairedDeviceList : (body) => withServerDetails(body, auth);
    // A paired device never hands a server a Vault item: the server could carry it to any address.
    const vaultKeys = (body: unknown) => vaultKeysOf(body, ownsVault() && !pairedDevice);
    if (method === "GET" && path === "/api/mcp/servers") {
      return json(res, 200, list(mcpServerResponse()));
    }

    const budgetOf = /^\/api\/bots\/([\w-]+)\/tool-budget$/.exec(path);
    if (method === "GET" && budgetOf) {
      if (!deps.bot(budgetOf[1]!)) return json(res, 404, userError("serverError.bot.missing"));
      return json(res, 200, { budget: toolBudgetOf(budgetOf[1]!) ?? null });
    }

    const ofBot = /^\/api\/bots\/([\w-]+)\/mcp-servers$/.exec(path);
    if (method === "GET" && ofBot) {
      const bot = deps.bot(ofBot[1]!);
      if (!bot) return json(res, 404, userError("serverError.bot.missing"));
      return json(res, 200, { servers: botMcpServers(mcpServerResponse().servers, bot) });
    }

    const mcpTest = /^\/api\/mcp\/servers\/([a-z][a-z0-9_-]{0,31})\/test$/.exec(path);
    if (method === "POST" && mcpTest) {
      const controller = new AbortController();
      const disconnect = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.once("close", disconnect);
      try {
        const name = mcpTest[1]!;
        const test = async (signal: AbortSignal) => {
          const tested = await config.test(name, {
            signal,
            person: (url) => {
              const member = auth.kind === "session" ? sessionMember(auth.session) : null;
              return member ? deps.teamConnections.people.connection(personKey({ id: "", email: member.member.email }), name, url) : null;
            },
            lender: deps.lender?.(auth) ?? null,
          });
          if ("body" in tested && tested.status === 200) void deps.connectionHealth?.tested(name, tested.body as McpProbeResult).catch(() => {});
          return tested;
        };
        const long = downloads(name);
        const result = long === null ? await test(controller.signal) : await longTest(long, controller.signal, test);
        if (result === "pending") return json(res, 200, { ok: false, reason: "starting", error: STILL_STARTING });
        return answer(res, json, result, list);
      } finally {
        res.off("close", disconnect);
      }
    }

    const mcpSignIn = /^\/api\/mcp\/servers\/([a-z][a-z0-9_-]{0,31})\/(sign-in|sign-out)(?:\/([0-9a-f-]{36}))?$/.exec(path);
    if (mcpSignIn) {
      const [, name, action, flowId] = mcpSignIn;
      const raw = cfg.mcpServers?.[name!];
      const parsed = raw === undefined ? null : parseStoredMcpServer(name!, raw);
      if (!parsed?.ok) return json(res, 404, { error: mcpServerNotFound(name!) });
      if (!isRemoteMcpServer(parsed.server)) return json(res, 400, { error: "Only servers reached by URL can be signed in to." });
      if (parsed.server.runsOn) return json(res, 409, { error: runsElsewhere(parsed.server.runsOn) });
      const url = parsed.server.url;
      const own = ownSignIn(auth, name!), oauth = own?.oauth ?? mcpOAuth;
      if (action === "sign-out" && method === "POST" && !flowId) {
        await oauth.signOut(name!, url);
        return json(res, 200, list(mcpServerResponse()));
      }
      const owner = auth.kind === "session" ? auth.session.id : "loopback";
      res.setHeader("Cache-Control", "no-store");
      try {
        if (action === "sign-in" && method === "GET" && flowId) {
          const status = oauth.status(name!, flowId, owner);
          return status ? json(res, 200, { auth: status }) : json(res, 404, { error: "This sign-in is no longer available in this browser. Start again." });
        }
        if (action === "sign-in" && method === "DELETE") {
          oauth.cancelFlow(name!, owner, flowId);
          return json(res, 200, { ok: true });
        }
        if (action === "sign-in" && method === "POST" && flowId) {
          if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
            return json(res, 415, { error: "content-type must be application/json" });
          }
          const body = await readBody(req, 20_480);
          if (typeof body?.callbackUrl !== "string") return json(res, 400, { error: "A complete callbackUrl is required." });
          return json(res, 200, { auth: await oauth.completeCallback(name!, flowId, body.callbackUrl, owner) });
        }
        if (action === "sign-in" && method === "POST" && !flowId) {
          // A browser on another computer comes back to the https address it uses now, when this server vouches for it.
          const remote = auth.kind === "session" && (isProxied(req) || !isLoopbackHost(req.headers.host));
          const origin = remote
            ? mcpCallbackOrigin(provesSameOrigin(req) ? requestOrigin(req) : null,
              [CLOUD_HOME?.publicOrigin, hostedWorkspaceConfiguration()?.tenant.origin, savedCustomDomain(), FALLBACK_PUBLIC_URL])
            : null;
          if (own) deps.teamConnections.people.remember(own.person, own.email);
          const started = await oauth.start(name!, url, undefined, owner, { remote, origin });
          if (auth.kind === "session" && !sessions.isLive(auth.session.id)) {
            oauth.revokeOwner(owner);
            return json(res, 401, { error: "Your session ended. Start a new sign-in." });
          }
          return json(res, 200, { auth: started });
        }
      } catch (error) {
        if (error instanceof McpSignInError) return json(res, error.status, { error: error.message, ...userErrorFields(error) });
        if (error instanceof McpOAuthError) return json(res, 400, { error: error.message, code: error.code });
        if (method === "POST" && !flowId) return json(res, 502, { error: error instanceof Error ? error.message : "Sign-in could not start." });
        throw error;
      }
      return json(res, 405, { error: "method not allowed" });
    }

    if (method === "POST" && path === "/api/mcp/servers") {
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const body = await readBody(req);
      const name = typeof body?.name === "string" ? body.name : "";
      const parsed = parseMcpServerMutation(name, mcpServerBody(body));
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      if (pairedDevice && !isRemoteMcpServer(parsed.server)) return json(res, 403, { error: PAIRED_DEVICE_COMMAND });
      if (pairedDevice && body?.access !== undefined) return json(res, 403, { error: PAIRED_DEVICE_ACCESS });
      const chosen = body?.access === undefined || !deps.access ? null : parseMcpAccessRequest({ ...body.access, fingerprint: "-" });
      if (chosen && !chosen.ok) return json(res, 400, { error: chosen.error });
      const request = chosen?.ok ? chosen.value.request : null;
      const placed = deps.place ? await deps.place(parsed.server, auth) : { ok: true as const, server: parsed.server };
      if (!placed.ok) return json(res, 409, { error: placed.error });
      if (auth.kind === "session" && !sessions.isLive(auth.session.id)) return json(res, 401, { error: "unauthorized: this session has expired or was revoked" });
      const caller = request && deps.access ? mcpAccessCaller(deps.access, auth, req) : null;
      if (request && caller && deps.access) {
        // Before the row or any bot is written: the server as it will be saved, placement included, must be one bots can be chosen for.
        const checked = deps.access.check(name, placed.server, request, caller);
        if (!checked.ok) return json(res, checked.status, accessFailureBody(checked));
      }
      // Security: saved with its choice marked unfinished from the first write, so it cannot be turned on before every bot is where it was chosen to be.
      const added = config.add(name, request ? { ...placed.server, ...(request.mode === "all" ? {} : { optIn: true as const }), accessPending: true } : placed.server, vaultKeys(body));
      if (added.status < 300) deps.connectionHealth?.added("mcp", name, auth.kind === "session" ? auth.session.email ?? null : null);
      if (added.status >= 300 || !request || !caller || !deps.access) return answer(res, json, added, list);
      const saved = deps.access.apply(name, request, null, caller);
      if (!saved.ok) {
        const view = saved.view ?? (() => { const read = deps.access!.read(name, caller); return read.ok ? read.value : undefined; })();
        return json(res, saved.status, { ...accessFailureBody(saved), ...(view ? { view } : {}), added: true, name });
      }
      return answer(res, json, { status: 201, body: { ...mcpServerResponse(), access: { written: saved.value.written, gains: saved.value.gains } } }, list);
    }

    // The {"mcpServers": {...}} block other agent tools write; imported servers stay disabled until enabled.
    if (method === "POST" && path === "/api/mcp/servers/import") {
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      return answer(res, json, await config.addMany(async () => {
        const body = await readBody(req);
        const text = typeof body?.json === "string" ? body.json : "";
        if (auth.kind === "session" && !sessions.isLive(auth.session.id)) {
          return { status: 401, ...userError("serverError.auth.sessionRevoked") };
        }
        if (!text.trim()) return { status: 400, error: "Paste the JSON block first." };
        const parsed = parseMcpServersImport(text);
        if (!parsed.ok) return { status: 400, error: parsed.error };
        if (pairedDevice && !Object.values(parsed.servers).every(isRemoteMcpServer)) return { status: 403, error: PAIRED_DEVICE_COMMAND };
        const servers: Record<string, StoredMcpServer> = {};
        for (const [name, server] of Object.entries(parsed.servers)) {
          const placed = deps.place ? await deps.place(server, auth) : { ok: true as const, server };
          if (!placed.ok) return { status: 409, error: placed.error };
          servers[name] = placed.server;
        }
        return { servers };
      }), list);
    }

    const mcpServerRoute = /^\/api\/mcp\/servers\/([a-z][a-z0-9_-]{0,31})$/.exec(path);
    if (mcpServerRoute && ["PUT", "PATCH", "DELETE"].includes(method)) {
      if (method !== "DELETE" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const name = mcpServerRoute[1]!;
      if (method === "DELETE") {
        const removed = config.remove(name);
        if (removed.status < 300) deps.connectionHealth?.removed("mcp", name);
        return answer(res, json, removed, list);
      }
      const body = await readBody(req);
      const current = cfg.mcpServers ?? {};
      if (!Object.hasOwn(current, name)) return json(res, 404, { error: mcpServerNotFound(name) });
      const existing = parseStoredMcpServer(name, current[name]);
      if (!existing.ok) return json(res, 400, { error: existing.error });
      if (method === "PATCH") {
        const key = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1 ? Object.keys(body)[0] : undefined;
        if ((key !== "enabled" && key !== "apps") || typeof body[key] !== "boolean") {
          return json(res, 400, { error: "Only an enabled or apps boolean can be changed here." });
        }
        return answer(res, json, key === "enabled" ? config.setEnabled(name, body.enabled) : config.setApps(name, body.apps), list);
      }
      const { vaultKeys: _keys, optIn: _flag, accessPending: _pending, requireSelectedOnly, ...fields } = (body ?? {}) as Record<string, unknown>;
      if (requireSelectedOnly !== undefined && requireSelectedOnly !== true) return json(res, 400, { error: "requireSelectedOnly must be true." });
      const parsed = parseMcpServerMutation(name, fields, existing.server);
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      if (pairedDevice && !(isRemoteMcpServer(existing.server) && isRemoteMcpServer(parsed.server))) return json(res, 403, { error: PAIRED_DEVICE_COMMAND });
      // Security: a kept header, client secret or Vault pointer would follow a phone's new URL to a host it chose.
      if (pairedDevice && isRemoteMcpServer(existing.server) && isRemoteMcpServer(parsed.server) && (dropsUnseen(existing.server, parsed.server)
        || (parsed.server.url !== existing.server.url && !typedAgain(fields, parsed.server)))) return json(res, 403, { error: PAIRED_DEVICE_NEW_URL });
      return answer(res, json, config.replace(name, parsed.server, vaultKeys(body), requireSelectedOnly), list);
    }
    return PASS;
  };
}
