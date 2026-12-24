// A fake of the Cloud Admin's Google sign-in relay for personal Clouds (the Admin's docs/google-sign-in.md), served next to
// the fake Google. Config, start and token answer only a request signed by the one fake Cloud it knows (its machine id and
// bootstrap secret, a label per route, a nonce used once, within five minutes), and refuse a browser's Origin or
// Sec-Fetch-Site. The start takes no return address: it is always the Cloud's own callback. The callback checks the relay's
// own signed state and, standing in for the owner pressing Continue, sends the browser on to the Cloud with a 303 (Google's
// error with a 302). The token route adds the secret and passes Google's answer back unchanged.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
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

/** The one personal Cloud the fake Admin knows. */
export const FAKE_CLOUD = { machineId: "cloud-ada-1", secret: "b".repeat(43), origin: "https://ada.cloud.example" };

export interface FakeRelayState {
  /** The relay is set up (false: 503 not_set_up). */
  ready: boolean;
  /** Every route closes the connection: the Admin can't be reached. */
  down: boolean;
  /** What the Admin says of the Cloud: eligible, a Team Cloud (403), or a plan whose services are off (402). */
  cloud: "personal" | "team" | "inactive";
  services: Record<string, string[]>;
  /** The next token requests get this answer instead of Google's. */
  failToken: { status: number; error: string; retryAfter?: string } | null;
  /** The token route takes the request and never answers. */
  hangToken: boolean;
  /** The start answers with this Google address instead of its own. */
  startUrl: string | null;
  starts: Array<Record<string, unknown>>;
  /** Requests whose signature didn't hold (401). */
  refused: number;
  /** Browser-only headers the signed routes saw: the relay refuses requests that carry them. */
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

/** The Admin's `googleSignInSignature`, written out again here so the app's signer is checked against it, not itself. */
const signatureOf = (label: string, secret: string, machine: string, timestamp: string, nonce: string, body: string) =>
  createHmac("sha256", secret).update(`${label}\n${machine}\n${timestamp}\n${nonce}\n${createHash("sha256").update(body).digest("base64url")}`).digest("base64url");

export function fakeRelay(origin: () => string, app: { clientId: string; clientSecret: string } | undefined, relay: FakeRelayState) {
  const returnTo = `${FAKE_CLOUD.origin}/mcp-oauth/callback`;
  const nonces = new Set<string>();
  const key = () => createHmac("sha256", app?.clientSecret ?? "").update("google-sign-in state").digest();
  const sign = (payload: object) => {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${createHmac("sha256", key()).update(body).digest("base64url")}`;
  };
  const verify = (state: string): { r: string; s: string; x: number } | null => {
    const [body, mac] = state.split(".");
    if (!body || !mac) return null;
    const given = Buffer.from(mac, "base64url"), expected = createHmac("sha256", key()).update(body).digest();
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { r: string; s: string; x: number };
    return parsed.x > Date.now() ? parsed : null;
  };
  /** The caller's refusal, or null when it is the fake Cloud, signed for this route. */
  const refusal = (req: IncomingMessage, label: string, body: string): [number, Record<string, string>] | null => {
    for (const header of ["origin", "sec-fetch-site"]) if (req.headers[header] !== undefined) relay.browserHeaders.push(header);
    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] === "cross-site") return [403, { error: "browser_request_refused" }];
    const machine = String(req.headers["x-omb-cloud-machine"] ?? ""), timestamp = String(req.headers["x-omb-cloud-timestamp"] ?? "");
    const nonce = String(req.headers["x-omb-cloud-nonce"] ?? ""), presented = /^v1=([A-Za-z0-9_-]{43})$/.exec(String(req.headers["x-omb-cloud-signature"] ?? ""))?.[1];
    const signed = presented && machine === FAKE_CLOUD.machineId && /^[A-Za-z0-9_-]{16,128}$/.test(nonce)
      && presented === signatureOf(label, FAKE_CLOUD.secret, machine, timestamp, nonce, body)
      && Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300 && !nonces.has(nonce);
    if (!signed) { relay.refused += 1; return [401, { error: "cloud_signature_invalid" }]; }
    nonces.add(nonce);
    if (!relay.ready || !app) return [503, { error: "not_set_up" }];
    if (relay.cloud === "team") return [403, { error: "not_eligible" }];
    if (relay.cloud === "inactive") return [402, { error: "subscription_inactive" }];
    return null;
  };

  /** True when this was one of the relay's routes. */
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith("/api/google-sign-in")) return false;
    if (relay.down) { req.socket.destroy(); return true; }
    if (url.pathname === "/api/google-sign-in" && req.method === "GET") {
      relay.configAsks += 1;
      const refused = refusal(req, "omb-google-sign-in-config-v1", "");
      if (refused) return json(res, ...refused), true;
      json(res, 200, {
        ready: true, clientId: app!.clientId, redirectUri: `${origin()}/api/google-sign-in/callback`, issuer: origin(), returnTo,
        start: `${origin()}/api/google-sign-in/start`, tokenEndpoint: `${origin()}/api/google-sign-in/token`, revocationEndpoint: `${origin()}/revoke`,
        identityScopes: ["openid", "email"], services: [...Object.entries(relay.services).map(([id, scopes]) => ({ id, scopes })), { id: "maps", scopes: [scope("maps")] }],
      }, { "cache-control": "private, max-age=300" });
      return true;
    }
    if (url.pathname === "/api/google-sign-in/start" && req.method === "POST") {
      const text = await read(req);
      const refused = refusal(req, "omb-google-sign-in-start-v1", text);
      if (refused) return json(res, ...refused), true;
      const body = JSON.parse(text) as { services?: string[]; returnTo?: unknown; state?: string; codeChallenge?: string; loginHint?: string; consent?: boolean };
      relay.starts.push(body);
      if ("returnTo" in body) return json(res, 400, { error: "invalid_request" }), true;
      if (!Array.isArray(body.services) || !body.services.length || body.services.some((id) => !relay.services[id])) return json(res, 400, { error: "invalid_scope" }), true;
      if (!/^[A-Za-z0-9._~-]{16,256}$/.test(body.state ?? "") || !/^[A-Za-z0-9_-]{43}$/.test(body.codeChallenge ?? "")) return json(res, 400, { error: "invalid_request" }), true;
      const google = new URL(`${origin()}/o/oauth2/v2/auth`);
      const scopes = [...new Set([...body.services.flatMap((id) => relay.services[id]!), "openid", "email"])];
      for (const [name, value] of Object.entries({
        response_type: "code", client_id: app!.clientId, redirect_uri: `${origin()}/api/google-sign-in/callback`, scope: scopes.join(" "),
        access_type: "offline", include_granted_scopes: "true", code_challenge: body.codeChallenge!, code_challenge_method: "S256",
        state: sign({ v: 1, r: returnTo, s: body.state, x: Date.now() + 15 * 60_000, m: FAKE_CLOUD.machineId }),
        ...(body.consent ? { prompt: "consent" } : {}), ...(body.loginHint ? { login_hint: body.loginHint } : {}),
      })) google.searchParams.set(name, value);
      return json(res, 200, { url: relay.startUrl ?? google.toString(), expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), returnTo }), true;
    }
    if (url.pathname === "/api/google-sign-in/callback" && req.method === "GET") {
      const state = verify(url.searchParams.get("state") ?? "");
      const code = url.searchParams.get("code"), error = url.searchParams.get("error");
      if (!state || Boolean(code) === Boolean(error)) return res.writeHead(400, { "content-type": "text/plain" }).end("Invalid sign-in."), true;
      const back = new URL(state.r);
      if (code) back.searchParams.set("code", code); else back.searchParams.set("error", error!);
      back.searchParams.set("state", state.s);
      if (url.searchParams.has("iss")) back.searchParams.set("iss", url.searchParams.get("iss")!);
      return res.writeHead(code ? 303 : 302, { location: back.toString(), "cache-control": "no-store" }).end(), true;
    }
    if (url.pathname === "/api/google-sign-in/token" && req.method === "POST") {
      const text = await read(req);
      const refused = refusal(req, "omb-google-sign-in-token-v1", text);
      if (refused) return json(res, ...refused), true;
      const form = new URLSearchParams(text);
      relay.tokenRequests.push(form);
      if (form.has("client_secret")) return json(res, 400, { error: "invalid_request" }), true;
      if (form.has("client_id") && form.get("client_id") !== app!.clientId) return json(res, 400, { error: "invalid_request" }), true;
      if (relay.hangToken) return true;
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
        body: new URLSearchParams({ ...upstream, client_id: app!.clientId, client_secret: app!.clientSecret }).toString(),
      });
      res.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
      return true;
    }
    res.writeHead(404).end();
    return true;
  };
}
