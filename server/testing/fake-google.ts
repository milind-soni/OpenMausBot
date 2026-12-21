// A fake Google for tests: Google's accounts server (metadata, an /authorize that approves at once, a PKCE-checking token
// endpoint that never rotates refresh tokens, revocation that ends the whole grant) and one MCP endpoint per service with
// its protected-resource document. It behaves as Google does where tests lean on it: no dynamic registration; a refresh
// token only with access_type=offline, and only on the first consent or when consent is asked again; include_granted_scopes
// joins earlier grants of the same account, and the answer's scope names the whole grant; openid adds an ID token naming
// the account; an MCP call without a token still answers initialize and tools/list; any token it does not accept, or one
// from an app not made for an AI agent, gets 401 with error="invalid_token". `account` is whoever approves next, and
// `endGrant` is the person removing the app at myaccount.google.com/permissions.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { GOOGLE_ACCOUNT_URL, GOOGLE_SERVICES, type GoogleService } from "../../shared/google-mcp.ts";
import { createBuiltInGoogleSource } from "../google-sign-in-relay.ts";
import type { GoogleSignIn } from "../mcp-oauth-google.ts";
import { FAKE_CLOUD, fakeRelay, RELAY_SERVICES, type FakeRelayState } from "./fake-google-relay.ts";

export interface FakeGoogleOptions {
  /** Apps registered in Google Cloud: client id → secret. */
  clients?: Record<string, string>;
  /** Apps made without "Use this client for an AI-powered agent": their tokens are refused on every MCP call. */
  notForAgents?: string[];
  /** Scopes the person unticks on the consent screen. */
  withhold?: string[];
  /** Override the scopes returned by the token endpoint on sign-in or refresh. */
  answerScopes?: (scope: string) => string | undefined;
  /** Access token lifetime in seconds (default 3600). */
  expiresIn?: number;
  /** MausBot's own app: a Web client whose secret only the fake relay holds (fake-google-relay.ts). */
  builtIn?: { clientId: string; clientSecret: string };
  /** Where the app keeps the relay's last good config; none by default. */
  relayCache?: string;
  /** false: the app runs off a personal Cloud (desktop, self-hosted), which never asks the relay. */
  onCloud?: boolean;
  /** The revocation endpoint is down. */
  revokeFails?: boolean;
}

interface Grant { clientId: string; account: string; scopes: Set<string>; refresh: string | null; alive: boolean }
const EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email";

export interface FakeGoogle {
  origin: string;
  /** The services at this fake's addresses, under their real names and scopes. */
  services: GoogleService[];
  /** What the sign-in manager takes in place of the real Google. */
  signIn: GoogleSignIn;
  authorizations: URLSearchParams[];
  tokenRequests: URLSearchParams[];
  counts: { token: number; refresh: number; revoke: number };
  /** The bearer tokens each MCP call carried, by service id. */
  calls: Array<{ service: string; method: string; bearer: string | null }>;
  options: FakeGoogleOptions;
  /** The Google account that approves the next sign-in. */
  account: string;
  /** The person removes the app at Google: its grant for that account ends, behind the sign-in manager's back. */
  endGrant(clientId: string, account?: string): void;
  /** The Cloud Admin's sign-in relay, and what reached it. */
  relay: FakeRelayState;
  close(): Promise<void>;
}

const read = (req: IncomingMessage) => new Promise<string>((resolve) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk: string) => { body += chunk; });
  req.on("end", () => resolve(body));
});
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));

export async function startFakeGoogle(options: FakeGoogleOptions = {}): Promise<FakeGoogle> {
  const clients: Record<string, string> = { ...options.clients, ...(options.builtIn ? { [options.builtIn.clientId]: options.builtIn.clientSecret } : {}) };
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; grant: Grant; refresh: boolean }>();
  const access = new Map<string, Grant>();
  const refresh = new Map<string, Grant>();
  /** One grant per app: Google joins every consent of one person to one app. */
  const grants = new Map<string, Grant>();
  const fake: Pick<FakeGoogle, "authorizations" | "tokenRequests" | "counts" | "calls" | "options" | "account" | "endGrant" | "relay"> = {
    authorizations: [], tokenRequests: [], counts: { token: 0, refresh: 0, revoke: 0 }, calls: [], options, account: "ada@example.com",
    relay: { ready: true, down: false, cloud: "personal", services: { ...RELAY_SERVICES }, failToken: null, hangToken: false, startUrl: null, starts: [], refused: 0, browserHeaders: [], tokenRequests: [], configAsks: 0 },
    endGrant(clientId: string, account = fake.account) { const grant = grants.get(`${clientId} ${account}`); if (grant) grant.alive = false; },
  };
  let origin = "";

  const client = (req: IncomingMessage, form: URLSearchParams): string | null => {
    const basic = req.headers.authorization?.startsWith("Basic ") ? Buffer.from(req.headers.authorization.slice(6), "base64").toString("utf8").split(":").map((part) => decodeURIComponent(part.replace(/\+/g, " "))) : null;
    const [id, secret] = basic ?? [form.get("client_id") ?? "", form.get("client_secret") ?? ""];
    return id && Object.hasOwn(clients, id) && clients[id] === secret ? id : null;
  };
  const issue = (grant: Grant, withRefresh: boolean) => {
    const token = `ya29.${randomBytes(10).toString("hex")}`;
    access.set(token, grant);
    if (withRefresh) {
      grant.refresh = `1//${randomBytes(10).toString("hex")}`;
      refresh.set(grant.refresh, grant);
    }
    const scope = [...grant.scopes].join(" ");
    const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return {
      access_token: token, token_type: "Bearer", expires_in: options.expiresIn ?? 3600, scope: options.answerScopes ? options.answerScopes(scope) : scope,
      ...(withRefresh ? { refresh_token: grant.refresh } : {}),
      ...(grant.scopes.has("openid") ? { id_token: `${segment({ alg: "RS256" })}.${segment({ iss: origin, email: grant.account, sub: grant.account })}.c2ln` } : {}),
    };
  };
  const services = GOOGLE_SERVICES.map((service) => ({ ...service, url: "" }));

  const mcp = async (service: GoogleService, req: IncomingMessage, res: ServerResponse) => {
    const body = JSON.parse(await read(req) || "{}") as { id?: number; method?: string; params?: { name?: string } };
    const header = req.headers.authorization;
    const bearer = header?.startsWith("Bearer ") ? header.slice(7) : null;
    fake.calls.push({ service: service.id, method: body.method ?? "", bearer });
    const refused = () => json(res, 401, { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } },
      { "www-authenticate": 'Bearer realm="https://accounts.google.com/", error="invalid_token"' });
    if (bearer !== null) {
      const grant = access.get(bearer);
      if (!grant?.alive || options.notForAgents?.includes(grant.clientId)) return refused();
      const readThread = service.id === "gmail" && body.params?.name === "get_thread" && grant.scopes.has("https://www.googleapis.com/auth/gmail.readonly");
      if (body.method === "tools/call" && !readThread && !service.scopes.every((scope) => grant.scopes.has(scope))) {
        return json(res, 403, { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } });
      }
    } else if (body.method === "tools/call") {
      return refused();
    }
    if (body.id === undefined) return res.writeHead(202).end();
    const result = body.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "StatelessServer", version: "ESF" } }
      : body.method === "tools/list"
        ? { tools: [{ name: `list_${service.id}`, description: "Lists things.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }] }
        : body.method === "tools/call" ? { content: [{ type: "text", text: `${service.label} answered` }] } : {};
    return json(res, 200, { jsonrpc: "2.0", id: body.id, result });
  };

  const relay = fakeRelay(() => origin, options.builtIn, fake.relay);
  const server = createServer((req, res) => void (async () => {
    const url = new URL(req.url ?? "/", origin);
    if (await relay(req, res, url)) return;
    const service = services.find((each) => url.pathname === new URL(each.url).pathname);
    if (req.method === "POST" && service) return mcp(service, req, res);
    if (service) return res.writeHead(405, { allow: "POST" }).end();
    const documented = services.find((each) => url.pathname === `/.well-known/oauth-protected-resource${new URL(each.url).pathname}`);
    if (req.method === "GET" && documented) {
      return json(res, 200, { authorization_servers: [`${origin}/`], bearer_methods_supported: ["header"], resource: documented.url, scopes_supported: documented.scopes });
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      return json(res, 200, {
        issuer: origin, authorization_endpoint: `${origin}/o/oauth2/v2/auth`, token_endpoint: `${origin}/token`, revocation_endpoint: `${origin}/revoke`,
        code_challenge_methods_supported: ["plain", "S256"], token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (req.method === "GET" && url.pathname === "/o/oauth2/v2/auth") {
      const params = url.searchParams;
      fake.authorizations.push(params);
      const redirect = new URL(params.get("redirect_uri") ?? "");
      redirect.searchParams.set("state", params.get("state") ?? "");
      redirect.searchParams.set("iss", origin);
      const clientId = params.get("client_id") ?? "";
      if (!Object.hasOwn(clients, clientId)) {
        redirect.searchParams.set("error", "invalid_client");
        return res.writeHead(302, { location: redirect.toString() }).end();
      }
      const asked = (params.get("scope") ?? "").split(" ").filter((scope) => scope && !options.withhold?.includes(scope));
      const key = `${clientId} ${fake.account}`;
      const earlier = grants.get(key);
      const joined = params.get("include_granted_scopes") === "true" && earlier?.alive;
      const grant: Grant = joined ? earlier! : { clientId, account: fake.account, scopes: new Set(), refresh: null, alive: true };
      for (const scope of asked) grant.scopes.add(scope === "email" ? EMAIL_SCOPE : scope);
      grants.set(key, grant);
      const code = `4/${randomBytes(8).toString("hex")}`;
      const offline = params.get("access_type") === "offline";
      codes.set(code, {
        clientId, redirectUri: params.get("redirect_uri") ?? "", challenge: params.get("code_challenge") ?? "", grant,
        refresh: offline && (params.get("prompt") === "consent" || !grant.refresh),
      });
      redirect.searchParams.set("code", code);
      return res.writeHead(302, { location: redirect.toString() }).end();
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(await read(req));
      fake.tokenRequests.push(form);
      const id = client(req, form);
      if (!id) return json(res, 401, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code") {
        fake.counts.token += 1;
        const entry = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const ok = entry && entry.clientId === id && entry.redirectUri === form.get("redirect_uri")
          && createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === entry.challenge;
        return ok ? json(res, 200, issue(entry.grant, entry.refresh)) : json(res, 400, { error: "invalid_grant" });
      }
      if (form.get("grant_type") === "refresh_token") {
        fake.counts.refresh += 1;
        const grant = refresh.get(form.get("refresh_token") ?? "");
        if (grant && !grant.alive) return json(res, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
        if (!grant?.alive || grant.clientId !== id) return json(res, 400, { error: "invalid_grant" });
        // Google keeps the refresh token: the answer carries none.
        return json(res, 200, issue(grant, false));
      }
      return json(res, 400, { error: "unsupported_grant_type" });
    }
    if (req.method === "POST" && url.pathname === "/revoke") {
      fake.counts.revoke += 1;
      if (options.revokeFails) return json(res, 503, { error: "backend_error" });
      const token = new URLSearchParams(await read(req)).get("token") ?? "";
      const grant = refresh.get(token) ?? access.get(token);
      if (!grant) return json(res, 400, { error: "invalid_token" });
      grant.alive = false;
      return res.writeHead(200).end();
    }
    res.writeHead(404).end();
  })());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const service of services) service.url = `${origin}/${service.id}/mcp/v1`;
  return Object.assign(fake, {
    origin,
    services,
    signIn: {
      services,
      accountUrl: GOOGLE_ACCOUNT_URL,
      // As on a personal Cloud (FAKE_CLOUD) whose Admin is this fake; `onCloud: false` is the desktop or a self-hosted server.
      builtIn: createBuiltInGoogleSource({ access: () => options.onCloud === false ? null : { admin: origin, publicOrigin: FAKE_CLOUD.origin, machineId: FAKE_CLOUD.machineId, secret: FAKE_CLOUD.secret },
        file: options.relayCache ?? null, known: GOOGLE_SERVICES.map((service) => service.id), google: { issuer: origin, authorizeOrigin: origin, revoke: `${origin}/revoke` } }),
      issuer: (issuer: string | undefined) => issuer?.replace(/\/+$/, "") === origin,
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  });
}
