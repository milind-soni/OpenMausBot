// Hosted workspace access is opt-in. The portal proves identity/membership;
// the local email allow-list remains an independent, narrowing check.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hostedWorkspaceConfiguration, type WorkspaceAccess, type WorkspaceAccessOptions } from "../../server/enterprise.ts";
import { isAllowedOrigin, isLoopbackHost, isProxied, parseCookies, requestSource, serializeSessionCookie } from "../../server/request-auth.ts";
import { cookieMaxAgeSeconds, type Scope, type SessionRecord } from "../../server/sessions.ts";
import { json, readBody } from "../../server/harness/http.ts";
import { MAUSBOT_LABEL } from "../../shared/extension-login.ts";
import { isInstallation, type SessionEndReason } from "../../shared/session-end.ts";
import { HOSTED_CONTRACT_ERROR, HOSTED_CONTRACT_VERSION, hostedContractCompatible } from "../../server/hosted-contract.ts";

const START = "/api/auth/hosted/start";
const CALLBACK = "/api/auth/hosted/callback";
/** MausBot redeems the portal's app grant here for a bearer session: the token in the body, never a cookie. */
export const HOSTED_APP_PATH = "/api/auth/hosted/app";
const APP_CODE = /^[A-Za-z0-9_-]{43}$/;
const TTL_MS = 300_000;
const MAX_PENDING = 1_000;
const START_WINDOW_MS = 60_000;
const STARTS_PER_SOURCE = 20;
const PROOF = /^[A-Za-z0-9_-]{43}$/;
const unavailable = { status: 503 as const, error: "Workspace sign-in is unavailable. Try again shortly." };
const denied = { status: 401 as const, error: "Workspace access ended. Sign in again." };
const incompatible = { status: 503 as const, error: HOSTED_CONTRACT_ERROR };

function equal(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Why the portal ended a grant (`reason` on its 401), as the tombstone the session leaves. */
export function endReason(body: unknown): SessionEndReason {
  const reason = body && typeof body === "object" ? Reflect.get(body, "reason") : undefined;
  if (reason === "device") return "installation_removed";
  if (reason === "expired") return "session_expired";
  return "session_revoked";
}

function lostReason(current: { email: string } | null, sessionEmail: string | undefined, body: unknown): SessionEndReason {
  if (!current) return endReason(body);
  return current.email === sessionEmail?.toLowerCase() ? "session_role_changed" : "session_revoked";
}

function identity(value: unknown): { email: string; scopes: Scope[] } | null {
  if (!value || typeof value !== "object") return null;
  const { email, role } = value as Record<string, unknown>;
  if (typeof email !== "string" || email.length > 320 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  if (role !== "admin" && role !== "member") return null;
  return { email: email.toLowerCase(), scopes: role === "admin" ? ["admin", "client"] : ["client"] };
}

export function createWorkspaceAccess(options: WorkspaceAccessOptions): WorkspaceAccess {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const config = hostedWorkspaceConfiguration(env);
  const cookieName = `__Host-${options.cookieName}_handoff`;
  const pending = new Map<string, { verifier: string; expiresAt: number }>();
  const starts = new Map<string, { count: number; expiresAt: number }>();
  const observed = new Map<string, SessionRecord>();
  let checking = false;

  const clearCookie = () => serializeSessionCookie(cookieName, "", { secure: true, maxAgeSeconds: 0 });
  const tenantHost = (req: IncomingMessage) => config !== null && req.headers.host?.toLowerCase() === config.tenant.host;
  const localOwner = (req: IncomingMessage) => !isProxied(req) && isLoopbackHost(req.headers.host) && isAllowedOrigin(typeof req.headers.origin === "string" ? req.headers.origin : undefined);
  const redirect = (res: ServerResponse, to: string) => { res.writeHead(302, { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" }); res.end(); };
  const failurePage = (res: ServerResponse, status: number, message = "Workspace sign-in could not finish.") => {
    res.setHeader("set-cookie", clearCookie());
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
    res.end(`<!doctype html><title>Workspace sign-in</title><p>${message}</p><a href="${START}">Try signing in again</a>`);
  };
  const post = async (path: string, body: object) => {
    if (!config || !options.entitled()) return { status: 503, body: null };
    try {
      const response = await fetchImpl(new URL(path, config.admin), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspace: config.workspace, ...body, contractVersion: HOSTED_CONTRACT_VERSION }),
        credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5_000),
      });
      // Security: an unreadable success is an outage (503 below), never a membership answer that revokes the session.
      const responseBody = response.ok ? await response.json() as unknown
        : response.status === 401 ? await response.json().catch(() => null) as unknown : null;
      // A protocol mismatch is recoverable deployment drift, not revocation.
      // Never silently retry an unsupported peer as an unversioned client.
      if (response.ok && responseBody && typeof responseBody === "object"
        && !hostedContractCompatible(Reflect.get(responseBody, "contractVersion"))) return { status: 409, body: null };
      return options.entitled() ? { status: response.status, body: responseBody } : { status: 503, body: null };
    } catch { return { status: 503, body: null }; }
  };
  const check = async (session: SessionRecord) => {
    if (!options.sessions.isLive(session.id)) { observed.delete(session.id); return denied; }
    const result = await post("/api/handoff/check", { grant: session.userId!.slice("portal:".length) });
    if (result.status === 409) { options.closeSessionStreams(session.id); return incompatible; }
    if (result.status !== 200 && result.status !== 401) {
      options.closeSessionStreams(session.id);
      return unavailable; // outage is not permanent membership removal
    }
    const current = result.status === 200 ? identity(result.body) : null;
    // A promotion never widens a session already issued, and keeps it; losing a scope ends it.
    if (!current || current.email !== session.email?.toLowerCase() || session.scopes.some((scope) => !current.scopes.includes(scope))) {
      options.sessions.revoke(session.id, lostReason(current, session.email, result.body));
      observed.delete(session.id);
      return denied;
    }
    return options.sessions.isLive(session.id) ? null : denied;
  };

  const startAllowed = (req: IncomingMessage): boolean => {
    const time = now();
    for (const [source, value] of starts) if (value.expiresAt <= time) starts.delete(source);
    const source = requestSource(req), recent = starts.get(source);
    if ((recent?.count ?? 0) >= STARTS_PER_SOURCE || (!recent && starts.size >= MAX_PENDING)) return false;
    starts.set(source, { count: (recent?.count ?? 0) + 1, expiresAt: recent?.expiresAt ?? time + START_WINDOW_MS });
    return true;
  };
  // Security: a code is single use, bound by the portal to the workspace, the PKCE challenge, the device and the
  // installation; only a verified exchange issues a portal: session.
  const redeemApp = async (req: IncomingMessage, res: ServerResponse) => {
    if (!config || !options.entitled()) return json(res, 503, { error: unavailable.error, code: "workspace_unavailable" });
    if (!tenantHost(req)) return json(res, 403, { error: "Use the configured workspace address.", code: "workspace_wrong_host" });
    if (!options.extensionOrigins?.().has(String(req.headers.origin ?? ""))) return json(res, 403, { error: "only MausBot may redeem an app grant", code: "workspace_not_extension" });
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "send JSON", code: "workspace_bad_request" });
    if (!startAllowed(req)) return json(res, 429, { error: "Too many sign-in attempts. Try again shortly.", code: "workspace_too_many" });
    const body = await readBody(req, 4_096).catch(() => null) as Record<string, unknown> | null;
    const { code, verifier, installation } = body ?? {};
    if (typeof code !== "string" || !APP_CODE.test(code) || typeof verifier !== "string" || !PROOF.test(verifier) || !isInstallation(installation)) {
      return json(res, 400, { error: "the app grant needs its code, verifier and installation", code: "workspace_bad_request" });
    }
    const result = await post("/api/handoff/consume", { code, verifier, kind: "app", installation });
    if (result.status === 409) return json(res, 503, { error: incompatible.error, code: "workspace_incompatible" });
    const user = result.status === 200 ? identity(result.body) : null;
    const grant = result.body && typeof result.body === "object" ? Reflect.get(result.body, "grant") : null;
    if (result.status === 401 || (result.status === 200 && (!user || typeof grant !== "string" || !PROOF.test(grant)))) {
      return json(res, 401, { error: "That sign-in code ran out or was already used.", code: "workspace_code_invalid" });
    }
    if (result.status !== 200 || !user || typeof grant !== "string") return json(res, 503, { error: unavailable.error, code: "workspace_unavailable" });
    const label = typeof body?.label === "string" && body.label.trim() ? body.label.trim().slice(0, 80) : MAUSBOT_LABEL;
    const issued = options.sessions.issuePortal({ email: user.email, grant, scopes: user.scopes, label, installation });
    if (!options.sessions.authenticate(issued.token)) return json(res, 403, { error: "This workspace's sign-in list doesn't include you.", code: "workspace_not_listed" });
    return json(res, 200, { token: issued.token, session: issued.session, environment: options.environment?.() ?? null, role: user.scopes.includes("admin") ? "admin" : "member" });
  };

  const access: WorkspaceAccess = {
    async handlePublic(req, res, url) {
      const path = url.pathname;
      if (req.method === "POST" && path === HOSTED_APP_PATH) { await redeemApp(req, res); return true; }
      if (req.method !== "GET" || !["/", "/pair", START, CALLBACK].includes(path)) return false;
      if ((path === "/" || path === "/pair") && localOwner(req)) return false;
      if (!config || !options.entitled()) { failurePage(res, 503); return true; }
      if (!tenantHost(req)) { failurePage(res, 403); return true; }
      if (path === "/pair") { redirect(res, START); return true; }
      if (path === "/") {
        const token = parseCookies(req.headers.cookie).get(options.cookieName);
        const session = options.sessions.authenticate(token);
        if (session) {
          const failure = await access.authorize(req, { kind: "session", session, scopes: session.scopes, via: "cookie" });
          if (!failure) return false;
          if (failure.status === 503) { failurePage(res, 503, failure.error); return true; }
        }
        redirect(res, START); return true;
      }
      if (path === START) {
        const time = now();
        for (const [state, value] of pending) if (value.expiresAt <= time) pending.delete(state);
        for (const [source, value] of starts) if (value.expiresAt <= time) starts.delete(source);
        const source = requestSource(req), recent = starts.get(source);
        // Bound both anonymous allocations and source accounting. Reject new
        // work instead of evicting another person's live sign-in or cookie.
        if (pending.size >= MAX_PENDING || (recent?.count ?? 0) >= STARTS_PER_SOURCE || (!recent && starts.size >= MAX_PENDING)) {
          res.writeHead(429, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "retry-after": String(START_WINDOW_MS / 1_000) });
          res.end("<!doctype html><title>Workspace sign-in</title><p>Too many sign-in attempts. Try again shortly.</p>");
          return true;
        }
        starts.set(source, { count: (recent?.count ?? 0) + 1, expiresAt: recent?.expiresAt ?? time + START_WINDOW_MS });
        const state = randomBytes(32).toString("base64url");
        const verifier = randomBytes(32).toString("base64url");
        pending.set(state, { verifier, expiresAt: time + TTL_MS });
        res.setHeader("set-cookie", serializeSessionCookie(cookieName, `${state}.${verifier}`, { secure: true, maxAgeSeconds: TTL_MS / 1_000 }));
        const target = new URL("/connect", config.admin);
        target.search = new URLSearchParams({ workspace: config.workspace, state, challenge: createHash("sha256").update(verifier).digest("base64url") }).toString();
        redirect(res, target.href); return true;
      }
      const state = url.searchParams.get("state") ?? "";
      const code = url.searchParams.get("code") ?? "";
      const saved = pending.get(state);
      const cookie = parseCookies(req.headers.cookie).get(cookieName) ?? "";
      if (!saved || saved.expiresAt <= now() || !equal(cookie, `${state}.${saved.verifier}`)
        || !PROOF.test(code) || url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length !== 1) {
        failurePage(res, 400); return true;
      }
      pending.delete(state); // consume before the backchannel await, including failures
      res.setHeader("set-cookie", clearCookie());
      const result = await post("/api/handoff/consume", { code, verifier: saved.verifier });
      if (result.status === 409) { failurePage(res, 503, incompatible.error); return true; }
      const user = identity(result.body);
      const grant = result.body && typeof result.body === "object" ? Reflect.get(result.body, "grant") : null;
      if (result.status !== 200 || !user || typeof grant !== "string" || !PROOF.test(grant)) {
        failurePage(res, result.status === 401 ? 401 : 503); return true;
      }
      const issued = options.sessions.issuePortal({ email: user.email, grant, scopes: user.scopes });
      // Local allow-list narrowing stays the default. Only explicit portal
      // membership mode may delegate it for this verified issuance path.
      if (!options.sessions.authenticate(issued.token)) { failurePage(res, 403); return true; }
      res.setHeader("set-cookie", [clearCookie(), serializeSessionCookie(options.cookieName, issued.token, { secure: true, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) })]);
      redirect(res, "/"); return true;
    },
    async authorize(req, auth) {
      if (auth.kind === "loopback") return null;
      if (!config || !options.entitled()) return unavailable;
      if (!tenantHost(req)) return { status: 403, error: "Use the configured workspace address." };
      if (!auth.session.userId?.startsWith("portal:") || auth.session.userId.length <= "portal:".length) return denied;
      observed.set(auth.session.id, auth.session);
      return check(auth.session);
    },
    async revalidate() {
      if (checking) return;
      checking = true;
      try { await Promise.all([...observed.values()].map(check)); }
      finally { checking = false; }
    },
  };
  return access;
}
