// The routes a one-time move to the person's own Cloud uses for connections. GET /api/cloud-connections, on either
// side, names this server's connections (never a secret) with the engines it runs and the programs it has. On a Cloud
// home: POST /api/cloud-connections/connected-apps makes this Cloud act as the computer's connected-apps account (a
// one-time code from OpenMausBot's service, or the person's own Composio project); PUT
// /api/cloud-connections/mcp/<name>/sign-in takes a sign-in that moved; PUT
// /api/cloud-connections/held-keys keeps a trial's moved keys unused while its Claude credit lasts; PUT
// /api/cloud-connections/email takes the person's mailboxes. Admin scope
// (request-auth's default): only the owner's app reaches them.
import { z } from "zod";

import type { ConnectionListing } from "../cloud-connections.ts";
import type { ShareOutcome } from "../composio-share.ts";
import { parseMcpOAuthRecord, type McpOAuthRecord } from "../mcp-oauth-store.ts";
import type { McpRunsOn } from "../mcp-registry.ts";
import type { PortableProviderKeysSnapshot } from "../provider-keys-sync.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const SLUG = /^[a-z0-9_][a-z0-9_-]{0,80}$/u;
const SIGN_IN = /^\/api\/cloud-connections\/mcp\/([a-z][a-z0-9_-]{0,31})\/sign-in$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const connectSchema = z.union([
  z.object({ share: z.string().regex(/^[0-9a-f]{64}$/u), apps: z.array(z.string().regex(SLUG)).max(500).optional() }).strict(),
  z.object({ apiKey: z.string().trim().min(1).max(500), userId: z.string().min(1).max(200), apps: z.array(z.string().regex(SLUG)).max(500).optional() }).strict(),
]);

export interface ConnectionsAnswer {
  /** This server's own computer, which an MCP server that needs it is marked as running on. */
  computer: McpRunsOn;
  connections: ConnectionListing[];
  /** Every key provider this server has a key for, by connection id, also one that is not listed because it stays here. */
  heldKeys?: string[];
  /** Non-secret SHA-256 digests of portable API-key providers and custom providers kept in step across places. */
  providerDigests?: Record<string, string>;
  /** The engines (instance ids) ready to run here now. */
  engines: string[];
  /** Programs a command-line MCP server may start that this server has. */
  commands: string[];
  /** False on a server with no connected-apps service of MausBot's: connected apps through that service can't move here. */
  managedApps?: false;
}

export type Adopted = { ok: true; outcome: "adopted" | "kept" } | { ok: false; status: number; error: string };

export interface CloudConnectionRouteDeps {
  /** Only a Cloud home takes connections, and a server of one person's own from that person's session (`ownHome`). */
  cloudHome: boolean;
  ownHome?(auth: RequestAuth): boolean;
  /** A Team Cloud: a person's own connections (a share, a sign-in, a mailbox) are refused with one plain line. */
  personalRefusal?: (what: string) => string | null;
  list(): Promise<ConnectionsAnswer>;
  adoptShare(code: string): Promise<ShareOutcome>;
  adoptOwn(apiKey: string, userId: string): Promise<ShareOutcome>;
  /** Which of these connected apps are connected here now. */
  composioConnected(slugs: string[]): Promise<Record<string, boolean>>;
  /** `replaces`: the digest of the sign-in this computer moved here before, which a newer one may replace. */
  adoptSignIn(name: string, record: McpOAuthRecord, replaces: string | null): Adopted;
  /** The person's mailboxes with their passwords; one already here at that address stays. */
  adoptEmail?(accounts: unknown[]): { adopted: number; kept: number };
  /** Keeps the keys of these engines unused while a trial's Claude credit lasts; false when they run now. */
  holdKeys?(engines: string[]): boolean;
  /** Portable API-key providers and custom providers on a personal Cloud home, for syncing back to this computer. */
  providerKeys?(): PortableProviderKeysSnapshot;
}

export function createCloudConnectionRoutes(deps: CloudConnectionRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path !== "/api/cloud-connections" && !path.startsWith("/api/cloud-connections/")) return PASS;
    res.setHeader("cache-control", "no-store");
    if (path === "/api/cloud-connections") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      return json(res, 200, await deps.list());
    }
    if (!deps.cloudHome && deps.ownHome?.(auth) !== true) return json(res, 404, { error: "not found" });
    if (path === "/api/cloud-connections/held-keys") {
      if (method !== "PUT") return json(res, 405, { error: "method not allowed" });
      const asked = z.object({ for: z.array(z.string().regex(/^[\w.:-]{1,128}$/u)).max(20) }).safeParse(await readBody(req, 4096));
      if (!asked.success) return json(res, 400, { error: "send { for }: the engines a key runs" });
      return json(res, 200, { held: deps.holdKeys?.(asked.data.for) ?? false });
    }
    if (path === "/api/cloud-connections/provider-keys") {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
      const refused = deps.personalRefusal?.("provider keys");
      if (refused) { req.resume(); return json(res, 403, { error: refused }); }
      if (!deps.providerKeys) { req.resume(); return json(res, 404, { error: "not found" }); }
      await readBody(req, 4096);
      return json(res, 200, deps.providerKeys());
    }
    const signIn = SIGN_IN.exec(path);
    if (path !== "/api/cloud-connections/connected-apps" && path !== "/api/cloud-connections/email" && !signIn) return json(res, 404, { error: "not found" });
    if (method !== (path === "/api/cloud-connections/connected-apps" ? "POST" : "PUT")) return json(res, 405, { error: "method not allowed" });
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
    const refused = deps.personalRefusal?.(signIn ? signIn[1]! : path === "/api/cloud-connections/email" ? "Email" : "these apps");
    if (refused) { req.resume(); return json(res, 403, { error: refused }); }
    const body = await readBody(req, 64 * 1024);
    const replaces = url.searchParams.get("replaces");
    if (replaces !== null && !DIGEST.test(replaces)) return json(res, 400, { error: "replaces is a sign-in's digest" });

    if (signIn) {
      const record = parseMcpOAuthRecord(body);
      if (!record) return json(res, 400, { error: "send the sign-in as this computer keeps it" });
      const adopted = deps.adoptSignIn(signIn[1]!, record, replaces);
      return adopted.ok ? json(res, 200, { [adopted.outcome]: true }) : json(res, adopted.status, { error: adopted.error });
    }
    if (path === "/api/cloud-connections/email") {
      const accounts = (body as { accounts?: unknown } | null)?.accounts;
      if (!Array.isArray(accounts) || !deps.adoptEmail) return json(res, 400, { error: "send { accounts } as this computer keeps them" });
      return json(res, 200, deps.adoptEmail(accounts));
    }

    const parsed = connectSchema.safeParse(body);
    if (!parsed.success) return json(res, 400, { error: "send {share, apps} or {apiKey, userId, apps}" });
    const asked = parsed.data;
    let outcome: ShareOutcome;
    try {
      outcome = "share" in asked ? await deps.adoptShare(asked.share) : await deps.adoptOwn(asked.apiKey, asked.userId);
    } catch (error) {
      return json(res, 502, { error: error instanceof Error && error.message ? error.message.slice(0, 300) : "Connected apps could not be shared." });
    }
    if ("shared" in outcome) return json(res, 200, { shared: true });
    const wanted = [...new Set(asked.apps ?? [])];
    const connected = wanted.length ? await deps.composioConnected(wanted).catch(() => ({} as Record<string, boolean>)) : {};
    return json(res, 200, { kept: true, missing: wanted.filter((slug) => connected[slug] !== true) });
  };
}
