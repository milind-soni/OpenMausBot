// A fake of the Cloud Admin's Google sign-in relay (the Admin's docs/google-sign-in.md), served next to the fake Google: the
// config, the start that builds Google's authorize address with the relay's own signed state, the callback that checks that
// state and sends the browser on to the app's `returnTo` with the app's own state, and the token route that adds the
// secret and passes Google's answer back unchanged. `failToken` makes the token route answer as the relay does when it
// can't serve (429 slow_down with Retry-After, 502 temporarily_unavailable); `down` makes every route unreachable-like.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { GOOGLE_SERVICES } from "../../shared/google-mcp.ts";

const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
const FILES = scope("drive.file");
/** The relay's own default list: no scope that needs Google's yearly audit, and no Gmail. */
export const RELAY_SERVICES: Record<string, string[]> = {
  calendar: [scope("calendar.calendarlist.readonly"), scope("calendar.events.freebusy"), scope("calendar.events.readonly"), scope("calendar.events")],
  tasks: [scope("tasks.readonly"), scope("tasks")],
  contacts: [scope("directory.readonly"), scope("userinfo.profile"), scope("contacts.readonly")],
  drive: [FILES],
  docs: [FILES, scope("documents.readonly"), scope("documents")],
  sheets: [FILES, scope("spreadsheets.readonly"), scope("spreadsheets")],
  slides: [FILES, scope("presentations.readonly"), scope("presentations")],
  chat: GOOGLE_SERVICES.find((service) => service.id === "chat")!.scopes.filter((each) => each !== scope("chat.messages.readonly")),
};

export interface FakeRelayState {
  /** The relay's config is answered (false: 503 not_set_up). */
  ready: boolean;
  /** Every route closes the connection: the Admin can't be reached. */
  down: boolean;
  /** The relay may send Google's answer on to a Cloud's own https callback. */
  cloudReturn?: boolean;
  services: Record<string, string[]>;
  /** The next token requests get this answer instead of Google's. */
  failToken: { status: number; error: string; retryAfter?: string } | null;
  starts: Array<Record<string, unknown>>;
  /** Browser-only headers the start and token routes saw: the relay refuses requests that carry them. */
  browserHeaders: string[];
  tokenRequests: URLSearchParams[];
  configAsks: number;
}

const read = (req: IncomingMessage) => new Promise<string>((resolve) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk: string) => { body += chunk; });
  req.on("end", () => resolve(body));
});
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));

export function fakeRelay(origin: () => string, app: { clientId: string; clientSecret: string } | undefined, relay: FakeRelayState) {
  const key = () => createHmac("sha256", app?.clientSecret ?? "").update("google-sign-in state").digest();
  const sign = (payload: object) => {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${createHmac("sha256", key()).update(body).digest("base64url")}`;
  };
  const verify = (state: string): { r: string; s: string; x: number } | null => {
    const [body, mac] = state.split(".");
    if (!body || !mac) return null;
    const expected = createHmac("sha256", key()).update(body).digest();
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { r: string; s: string; x: number };
    return parsed.x > Date.now() ? parsed : null;
  };
  const loopback = /^http:\/\/127\.0\.0\.1:(\d{4,5})\/mcp-oauth\/callback$/;
  const allowedReturn = (value: string) => {
    const port = Number(loopback.exec(value)?.[1]);
    return (port >= 1024 && port <= 65_535) || (relay.cloudReturn === true && /^https:\/\/[a-z0-9.-]+\/mcp-oauth\/callback$/.test(value));
  };

  /** True when this was one of the relay's routes. */
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith("/api/google-sign-in")) return false;
    if (relay.down) { req.socket.destroy(); return true; }
    const ready = relay.ready && app !== undefined;
    if (url.pathname === "/api/google-sign-in" && req.method === "GET") {
      relay.configAsks += 1;
      if (!ready) return json(res, 503, { ready: false, error: "not_set_up", error_description: "Not set up." }), true;
      json(res, 200, {
        ready: true, clientId: app.clientId, redirectUri: `${origin()}/api/google-sign-in/callback`, issuer: origin(),
        start: `${origin()}/api/google-sign-in/start`, tokenEndpoint: `${origin()}/api/google-sign-in/token`, revocationEndpoint: `${origin()}/revoke`,
        identityScopes: ["openid", "email"], services: [...Object.entries(relay.services).map(([id, scopes]) => ({ id, scopes })), { id: "maps", scopes: [scope("maps")] }],
        returns: relay.cloudReturn ? ["loopback", "cloud"] : ["loopback"],
      }, { "cache-control": "public, max-age=300" });
      return true;
    }
    if (!ready) return json(res, 503, { error: "not_set_up" }), true;
    for (const header of ["origin", "sec-fetch-site"]) if (req.method === "POST" && req.headers[header] !== undefined) relay.browserHeaders.push(header);
    if (url.pathname === "/api/google-sign-in/start" && req.method === "POST") {
      const body = JSON.parse(await read(req)) as { services?: string[]; returnTo?: string; state?: string; codeChallenge?: string; loginHint?: string; consent?: boolean };
      relay.starts.push(body);
      if (!Array.isArray(body.services) || !body.services.length || body.services.some((id) => !relay.services[id])) return json(res, 400, { error: "invalid_scope" }), true;
      if (typeof body.returnTo === "string" && !relay.cloudReturn && body.returnTo.startsWith("https://")) return json(res, 400, { error: "cloud_return_off" }), true;
      if (typeof body.returnTo !== "string" || !allowedReturn(body.returnTo)) return json(res, 400, { error: "invalid_request" }), true;
      if (!/^[A-Za-z0-9._~-]{16,256}$/.test(body.state ?? "") || !/^[A-Za-z0-9_-]{43}$/.test(body.codeChallenge ?? "")) return json(res, 400, { error: "invalid_request" }), true;
      const google = new URL(`${origin()}/o/oauth2/v2/auth`);
      const scopes = [...new Set([...body.services.flatMap((id) => relay.services[id]!), "openid", "email"])];
      for (const [name, value] of Object.entries({
        response_type: "code", client_id: app.clientId, redirect_uri: `${origin()}/api/google-sign-in/callback`, scope: scopes.join(" "),
        access_type: "offline", include_granted_scopes: "true", code_challenge: body.codeChallenge!, code_challenge_method: "S256",
        state: sign({ v: 1, r: body.returnTo, s: body.state, x: Date.now() + 15 * 60_000 }),
        ...(body.consent ? { prompt: "consent" } : {}), ...(body.loginHint ? { login_hint: body.loginHint } : {}),
      })) google.searchParams.set(name, value);
      return json(res, 200, { url: google.toString(), expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() }), true;
    }
    if (url.pathname === "/api/google-sign-in/callback" && req.method === "GET") {
      const state = verify(url.searchParams.get("state") ?? "");
      const code = url.searchParams.get("code"), error = url.searchParams.get("error");
      if (!state || !allowedReturn(state.r) || Boolean(code) === Boolean(error)) return res.writeHead(400, { "content-type": "text/plain" }).end("Invalid sign-in."), true;
      const back = new URL(state.r);
      if (code) back.searchParams.set("code", code); else back.searchParams.set("error", error!);
      back.searchParams.set("state", state.s);
      if (url.searchParams.has("iss")) back.searchParams.set("iss", url.searchParams.get("iss")!);
      return res.writeHead(302, { location: back.toString(), "cache-control": "no-store" }).end(), true;
    }
    if (url.pathname === "/api/google-sign-in/token" && req.method === "POST") {
      const form = new URLSearchParams(await read(req));
      relay.tokenRequests.push(form);
      if (form.has("client_secret")) return json(res, 400, { error: "invalid_request" }), true;
      if (form.has("client_id") && form.get("client_id") !== app.clientId) return json(res, 400, { error: "invalid_client" }), true;
      if (relay.failToken) {
        const { status, error, retryAfter } = relay.failToken;
        return json(res, status, { error }, retryAfter ? { "retry-after": retryAfter } : {}), true;
      }
      const grant = form.get("grant_type");
      const upstream: Record<string, string> | null = grant === "authorization_code"
        ? { grant_type: grant, code: form.get("code") ?? "", code_verifier: form.get("code_verifier") ?? "", redirect_uri: `${origin()}/api/google-sign-in/callback` }
        : grant === "refresh_token" ? { grant_type: grant, refresh_token: form.get("refresh_token") ?? "" } : null;
      if (!upstream) return json(res, 400, { error: "unsupported_grant_type" }), true;
      const answer = await fetch(`${origin()}/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...upstream, client_id: app.clientId, client_secret: app.clientSecret }).toString(),
      });
      res.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
      return true;
    }
    res.writeHead(404).end();
    return true;
  };
}
