import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { appendAdminAction, appendAdminActionDurable } from "../admin-activity.ts";
import { EntraOidc, EntraOidcError, ENTRA_FLOW_COOKIE } from "../entra-oidc.ts";
import { createEntraSourceDiagnostic, type EntraSourceDiagnostic } from "../entra-source-diagnostics.ts";
import { labelFromUserAgent, parseCookies, requestSource, serializeSessionCookie } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "../sessions.ts";

const FLOW_COOKIE = `${ENTRA_FLOW_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`;
const sourceDiagnostic = createEntraSourceDiagnostic();
const MESSAGES = {
  flow: "This Microsoft sign-in expired, was already used, or was denied. Start again.",
  provider: "Microsoft sign-in is temporarily unavailable. Your existing local sessions are unchanged.",
  validation: "Microsoft sign-in could not be validated. Start again or contact your administrator.",
} as const;

export interface EntraSignInRouteDeps {
  entra: EntraOidc | null;
  sessions: Pick<SessionRegistry, "issueEntra">;
  cookieName: string;
  dataDir: string;
  podIdentity?: string;
  writeAudit?: typeof appendAdminActionDurable;
}

function headers(res: ServerResponse): void {
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
}

async function diagnostic(deps: EntraSignInRouteDeps, action: string, after: Record<string, unknown>): Promise<void> {
  try {
    await (deps.writeAudit ?? appendAdminActionDurable)(deps.dataDir, {
      category: "session", action, after, actor: { kind: "worker" },
    });
  } catch {
    console.error("entra sign-in: durable diagnostic audit failed");
  }
}

async function failure(res: ServerResponse, error: EntraOidcError, requestId: string, route: string, deps: EntraSignInRouteDeps, source: EntraSourceDiagnostic): Promise<void> {
  const status = error.kind === "provider" ? 502 : 401;
  await diagnostic(deps, `session.entra_${error.kind}`, { requestId, outcome: error.kind, route, podIdentity: deps.podIdentity ?? process.env.HOSTNAME ?? "unknown", ...source, ...error.flowDiagnostic });
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "set-cookie": FLOW_COOKIE });
  res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Microsoft sign-in</title><main><h1>Microsoft sign-in</h1><p role="alert">${MESSAGES[error.kind]}</p><p><a href="/">Return to OpenMausBot</a></p></main></html>`);
}

export async function entraSignInRoute(deps: EntraSignInRouteDeps, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const path = url.pathname, method = req.method ?? "GET";
  if ((path !== "/api/auth/entra/start" && path !== "/api/auth/entra/callback") || method !== "GET") return false;
  headers(res);
  if (!deps.entra) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }
  const requestId = randomUUID();
  const source = sourceDiagnostic(req);
  if (path === "/api/auth/entra/start") {
    try {
      const started = await deps.entra.start(requestSource(req));
      await diagnostic(deps, "session.entra_start", { requestId, outcome: "start", route: path, podIdentity: deps.podIdentity ?? process.env.HOSTNAME ?? "unknown", ...source });
      res.writeHead(303, {
        location: started.authorizationUrl,
        "set-cookie": `${ENTRA_FLOW_COOKIE}=${started.flowCookie}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=600`,
      });
      res.end();
    } catch (error) {
      await failure(res, error instanceof EntraOidcError ? error : new EntraOidcError("provider"), requestId, path, deps, source);
    }
    return true;
  }
  try {
    const result = await deps.entra.callback(url, parseCookies(req.headers.cookie).get(ENTRA_FLOW_COOKIE), requestSource(req));
    const issued = deps.sessions.issueEntra({
      label: labelFromUserAgent(req.headers["user-agent"]),
      issuer: result.user.issuer,
      tenantId: result.user.tid,
      objectId: result.user.oid,
      email: result.user.email,
      groups: result.user.groups,
      role: result.user.role,
    });
    appendAdminAction(deps.dataDir, {
      category: "session", action: "session.entra_success",
      target: { kind: "entra-identity", id: `${result.user.issuer}|${result.user.tid}|${result.user.oid}`, name: result.user.email },
      after: { requestId, outcome: "success", ...source },
      actor: { kind: "session", sessionId: issued.session.id, label: issued.session.label, email: result.user.email },
    });
    res.writeHead(303, {
      location: "/",
      "set-cookie": [FLOW_COOKIE, serializeSessionCookie(deps.cookieName, issued.token, { secure: true, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) })],
    });
    res.end();
  } catch (error) {
    await failure(res, error instanceof EntraOidcError ? error : new EntraOidcError("validation"), requestId, path, deps, source);
  }
  return true;
}
