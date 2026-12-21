// The Google card's routes, for the owner or an admin. Signing in runs on any Google service's own
// /api/mcp/servers/<name>/sign-in route: every Google service shares the one Google sign-in (server/mcp-oauth-google.ts).
//   GET    /api/mcp/google          which services are on, which Google app signs in, the redirect address to register
//   PUT    /api/mcp/google          { services: ["gmail", …], readOnly?: boolean, app?: { clientId, clientSecret | true } | null }
//   DELETE /api/mcp/google          sign out of Google: every service, and the grant ended at Google
//   POST   /api/mcp/google/check    try a service with the sign-in; says when Google refuses a token it just issued
import { createGoogleConnection, type GoogleAppInput, type GoogleConnectionDeps } from "../google-connection.ts";
import { GOOGLE_NOT_ON_TEAM } from "../../shared/google-mcp.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createGoogleRoutes(deps: GoogleConnectionDeps & { teamCloud?: boolean }): RouteHandler {
  const google = createGoogleConnection(deps);
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/mcp/google" && path !== "/api/mcp/google/check") return PASS;
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Only the owner or an admin can manage the Google connection." });
    res.setHeader("Cache-Control", "no-store");
    // Each Google service would serve every member with one person's Google account, and members can't sign in their own.
    if (deps.teamCloud) return json(res, 409, { error: GOOGLE_NOT_ON_TEAM, code: "team-cloud" });
    if (path === "/api/mcp/google/check") {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const controller = new AbortController();
      const hangUp = () => { if (!res.writableEnded) controller.abort(); };
      res.once("close", hangUp);
      try {
        return json(res, 200, await google.check(controller.signal));
      } finally {
        res.off("close", hangUp);
      }
    }
    if (method === "GET") return json(res, 200, await google.load());
    if (method === "DELETE") return json(res, 200, await google.disconnect());
    if (method !== "PUT") return json(res, 405, { error: "method not allowed" });
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }
    const body = await readBody(req, 16_384);
    const services: unknown = body?.services;
    if (!Array.isArray(services) || services.length > 32 || services.some((id) => typeof id !== "string")) {
      return json(res, 400, { error: "services must be a list of Google service ids." });
    }
    const app = appInput(body?.app);
    if (app === false) return json(res, 400, { error: "app must be { clientId, clientSecret } or null." });
    if (body.readOnly !== undefined && typeof body.readOnly !== "boolean") return json(res, 400, { error: "readOnly must be a boolean." });
    const chosen = await google.choose(services as string[], app, body.readOnly);
    return chosen.ok ? json(res, 200, chosen.status) : json(res, chosen.status, { error: chosen.error, ...(chosen.code ? { code: chosen.code } : {}) });
  };
}

/** undefined keeps the saved app, null clears it; false: not an app. */
function appInput(value: unknown): GoogleAppInput | null | undefined | false {
  if (value === undefined || value === null) return value;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const { clientId, clientSecret } = value as Record<string, unknown>;
  if (typeof clientId !== "string") return false;
  if (clientSecret !== undefined && clientSecret !== true && typeof clientSecret !== "string") return false;
  return { clientId, ...(clientSecret !== undefined ? { clientSecret } : {}) };
}
