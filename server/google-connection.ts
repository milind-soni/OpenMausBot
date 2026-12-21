// The Google card in Plugins: which Google services are on, which Google app signs in, and the one sign-in they share.
// Each service is an ordinary URL MCP server entry under the name kept for it (shared/google-mcp.ts), written through
// the MCP servers' own config (server/host/mcp-config.ts), so organisation policy, each bot's server selection, a Team
// Cloud's scopes and every engine treat it like any other. A service that is on asks for its scopes; one turned off
// keeps its entry, off and asking for nothing, so the person's own Google app and each bot's choice stay.
// Security: no answer carries a client secret or a token. The person's own app's secret is kept on the entries the way
// any MCP server's app secret is (config.json, listed only as "configured"), so it moves with them to the person's Cloud.
import { googleReadScopes, type GoogleConnectionStatus, type GoogleServiceId } from "../shared/google-mcp.ts";
import type { McpConfig, McpConfigRefusal } from "./host/mcp-config.ts";
import { mcpOAuthRedirectUri, type McpOAuthManager } from "./mcp-oauth.ts";
import { GOOGLE_SIGN_IN, googleClient, isBuiltInApp, type GoogleSignIn } from "./mcp-oauth-google.ts";
import type { McpProbeResult } from "./mcp-probe.ts";
import type { McpOAuthRecord } from "./mcp-oauth-store.ts";
import { isRemoteMcpServer, parseStoredMcpServer, type McpOAuthClientConfig, type StoredRemoteMcpServer } from "./mcp-registry.ts";

export interface GoogleConnectionDeps {
  servers(): Record<string, unknown> | undefined;
  config: Pick<McpConfig, "add" | "replace" | "test">;
  mcpOAuth: Pick<McpOAuthManager, "authState" | "signOut" | "signInRecord" | "setGoogleReadOnly">;
  /** A test's own fake Google; the real one otherwise. */
  google?: GoogleSignIn;
}

/** The person's own Google app: a client ID, and its secret (`true` keeps the one saved for that same client ID). */
export interface GoogleAppInput {
  clientId: string;
  clientSecret?: string | true;
}

export type GoogleCheck = { ok: true } | { ok: false; problem: "agent-app" | "signed-out" | "failed"; error?: string };

/** Google client IDs and secrets are printable text on one line (RFC 6749 appendix A). */
const PRINTABLE = /^[\x21-\x7e]{1,512}$/;

export function createGoogleConnection(deps: GoogleConnectionDeps) {
  const google = deps.google ?? GOOGLE_SIGN_IN;

  /** Each service's entry: undefined for none, null for a server of another kind under the kept name. */
  const entryOf = (name: string, url: string): StoredRemoteMcpServer | null | undefined => {
    const raw = deps.servers()?.[name];
    if (raw === undefined) return undefined;
    const parsed = parseStoredMcpServer(name, raw);
    return parsed.ok && isRemoteMcpServer(parsed.server) && parsed.server.url === url && !parsed.server.runsOn
      ? parsed.server as StoredRemoteMcpServer : null;
  };
  const entries = () => google.services.map((service) => ({ service, entry: entryOf(service.name, service.url) }));
  const isOn = (entry: StoredRemoteMcpServer | null | undefined) => Boolean(entry?.enabled && entry.oauth?.scopes?.length);
  const ownApp = (): McpOAuthClientConfig | undefined => entries().find(({ entry }) => entry?.oauth?.clientId)?.entry?.oauth;

  const status = (): GoogleConnectionStatus => {
    // Which app signs in is decided by its client ID, as the sign-in itself decides it (mcp-oauth-google.ts).
    const signing = googleClient(google, (name, url) => entryOf(name, url)?.oauth);
    const builtIn = isBuiltInApp(google, signing?.clientId);
    const own = signing && !builtIn ? signing : undefined;
    const app = google.builtIn.current();
    // The built-in app offers some services in part, and some not at all: as the relay says (google-sign-in-relay.ts).
    const services: GoogleConnectionStatus["services"] = entries().map(({ service, entry }) => {
      const offered = builtIn ? app?.services[service.id] : service.scopes;
      return {
        id: service.id as GoogleServiceId,
        name: service.name,
        on: isOn(entry),
        signedIn: entry !== null && deps.mcpOAuth.authState(service.name, service.url) === "signed-in",
        ...(entry === null ? { taken: true as const } : {}),
        ...(!offered ? { ownAppOnly: true as const } : offered.length < service.scopes.length ? { limited: true as const } : {}),
      };
    });
    const on = services.filter((service) => service.on && !service.ownAppOnly);
    const first = google.services[0]!;
    const held = deps.mcpOAuth.signInRecord(first.name, first.url);
    return {
      account: !on.length ? "none" : on.every((service) => service.signedIn) ? "signed-in" : "needs-sign-in",
      app: own ? { source: "own", clientId: own.clientId } : builtIn ? { source: "built-in" } : { source: "none" },
      // Which services the built-in app offers, when there is one: the card switches back to it with these.
      ...(app ? { builtInOffers: google.services.filter((service) => app.services[service.id]).map((service) => service.id as GoogleServiceId) } : {}),
      readOnly: Boolean(held?.googleReadOnly),
      ...(held?.tokens ? { hasGrant: true as const } : {}),
      redirectUri: mcpOAuthRedirectUri(google.accountUrl),
      services,
      ...(held?.state === "signed-in" && held.account ? { email: held.account } : {}),
      ...(!own && !app && google.builtIn.refused() ? { builtInUnavailable: true as const } : {}),
      ...(held?.state === "signed-in" && held.refused ? { problem: held.refused } : {}),
    };
  };

  /** Sign out of Google: every service at once, and the grant ended at Google too. */
  const disconnect = async (held?: McpOAuthRecord): Promise<GoogleConnectionStatus> => {
    const first = google.services[0]!;
    const told = await deps.mcpOAuth.signOut(first.name, first.url, held);
    return { ...status(), ...(told ? {} : { revokeFailed: true as const }) };
  };

  /** Turn services on and off, and set or clear the person's own Google app (`null` goes back to OpenMausBot's). */
  const choose = async (wanted: readonly string[], app: GoogleAppInput | null | undefined, readOnly?: boolean): Promise<{ ok: true; status: GoogleConnectionStatus } | ({ ok: false } & McpConfigRefusal)> => {
    await google.builtIn.fresh();
    const known = new Set(google.services.map((service) => service.id as string));
    const unknown = wanted.find((id) => !known.has(id));
    if (unknown) return { ok: false, status: 400, error: `There is no Google service called "${unknown}".` };
    const current = entries();
    const taken = current.find(({ service, entry }) => entry === null && wanted.includes(service.id));
    if (taken) return { ok: false, status: 409, error: `An MCP server named ${taken.service.name} is already set up in MCP servers. Remove it there to turn on ${taken.service.label} here.` };

    const before = ownApp();
    let client: { clientId: string; clientSecret: string } | null;
    if (app === undefined) {
      client = before?.clientId && before.clientSecret ? { clientId: before.clientId, clientSecret: before.clientSecret } : null;
    } else if (app === null) {
      client = null;
    } else {
      const clientId = app.clientId.trim();
      const secret = app.clientSecret === true ? (before?.clientId === clientId ? before.clientSecret : undefined) : app.clientSecret?.trim();
      if (!PRINTABLE.test(clientId)) return { ok: false, status: 400, error: "Paste the client ID of your Google app." };
      if (!secret || !PRINTABLE.test(secret)) return { ok: false, status: 400, error: "Paste the client secret of your Google app too." };
      if (isBuiltInApp(google, clientId)) return { ok: false, status: 400, error: "That's MausBot's own Google app. Paste the client ID of an app you made, or use MausBot's Google app." };
      client = { clientId, clientSecret: secret };
    }
    if (app && !wanted.length && !current.some(({ entry }) => entry)) {
      return { ok: false, status: 400, error: "Turn on at least one Google service to connect." };
    }
    const builtIn = google.builtIn.current();
    if (!client && !builtIn && wanted.length) {
      return { ok: false, status: 400, error: "Set up your own Google app first: paste its client ID and secret." };
    }
    const ownAppOnly = client && !isBuiltInApp(google, client.clientId) ? undefined : google.services.find((service) => wanted.includes(service.id) && !builtIn?.services[service.id]);
    if (ownAppOnly) return { ok: false, status: 409, error: `${ownAppOnly.label} needs your own Google app for now. Set one up on this card, or turn ${ownAppOnly.label} off.` };

    // A sign-in belongs to the app that made it, and goes with the last service. It is ended at Google only once every
    // entry is written: a write that fails leaves the person signed in as before. Writing may already forget it here
    // (mcp-config.ts), so it is read first.
    const appChanged = (client?.clientId ?? null) !== (before?.clientId ?? null);
    const nothingOn = !wanted.length && current.some(({ entry }) => isOn(entry));
    const first = google.services[0]!;
    const held = deps.mcpOAuth.signInRecord(first.name, first.url);
    const reads = readOnly ?? (app !== null && !!held?.googleReadOnly);
    if (reads && !client) return { ok: false, status: 400, error: "Read-only access needs your own Google app." };
    if (held?.tokens && reads !== !!held.googleReadOnly) return { ok: false, status: 409, error: "Disconnect Google before changing access." };

    for (const { service, entry } of current) {
      if (entry === null) continue;
      const on = wanted.includes(service.id);
      const oauth: McpOAuthClientConfig = { ...client, ...(on ? { scopes: reads ? googleReadScopes(service) : [...service.scopes] } : {}) };
      const holds = Object.keys(oauth).length > 0;
      if (entry === undefined && !on) continue;
      const { oauth: _was, ...kept } = entry ?? {};
      const next: StoredRemoteMcpServer = { ...kept, type: "http", url: service.url, headers: {}, enabled: on, ...(holds ? { oauth } : {}) };
      if (entry && JSON.stringify(next) === JSON.stringify(entry)) continue;
      const result = entry ? deps.config.replace(service.name, next) : deps.config.add(service.name, next);
      if ("error" in result) {
        // Earlier entries may already be saved. A retry from one of them must not ask for writes.
        if ((reads || held?.googleReadOnly) && ownApp()) deps.mcpOAuth.setGoogleReadOnly(true);
        return { ok: false, ...result };
      }
    }
    const ended = appChanged || nothingOn ? disconnect(held) : undefined;
    deps.mcpOAuth.setGoogleReadOnly(reads);
    return { ok: true, status: ended ? await ended : status() };
  };

  /** Try the first service that is on with the sign-in: Google refusing a token it has just issued means its app was not
   * made for an AI agent. */
  const check = async (signal: AbortSignal): Promise<GoogleCheck> => {
    const first = status().services.find((service) => service.on && service.signedIn);
    if (!first) return { ok: false, problem: "signed-out" };
    const tested = await deps.config.test(first.name, { signal });
    if ("error" in tested) return { ok: false, problem: "failed", error: tested.error };
    const result = tested.body as McpProbeResult;
    if (result.ok) return { ok: true };
    if (result.auth === "required") {
      const service = google.services.find((each) => each.name === first.name)!;
      return { ok: false, problem: deps.mcpOAuth.authState(service.name, service.url) === "signed-in" ? "agent-app" : "signed-out" };
    }
    return { ok: false, problem: "failed", error: result.error };
  };

  /** The status once the relay's word on MausBot's own app is current: a stale copy is asked about again first, and a
   * relay that can't be reached leaves the last good one (google-sign-in-relay.ts). */
  const load = async (): Promise<GoogleConnectionStatus> => {
    await google.builtIn.fresh();
    return status();
  };

  return { status, load, choose, disconnect, check };
}

export type GoogleConnection = ReturnType<typeof createGoogleConnection>;
