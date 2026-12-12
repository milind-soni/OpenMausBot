// MausBot's own Google app, through the sign-in relay on the Cloud Admin (the Admin's docs/google-sign-in.md). Only a personal
// MausBot Cloud uses it: the app is a Google "Web application" client whose secret lives only on the Admin, and the relay
// answers only a personal Cloud's own server, proven by a request signed with the bootstrap secret it already shares with the
// Admin. The desktop app, self-hosted servers and Team Clouds never call it: they use the person's own Google app, straight
// to Google (mcp-oauth-google.ts).
//
// The Cloud makes its own PKCE verifier and state as for any sign-in. The relay builds Google's authorize address, takes
// Google's return, has the Cloud's owner press Continue on its page, and sends the browser on to this Cloud's own public
// callback. The code exchange and every refresh go through the relay, which adds the secret; revoking goes to Google.
//
// The relay's config says whether the app is available and which services Google approved for it. It is kept in memory and
// in the data folder, so a short Admin outage never turns the card to "own app only" and a sign-in made with the built-in app
// keeps counting its services. Only the relay's word that this Cloud can't use it (not set up, plan, Team) clears it.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { cloudSignedTimestamp } from "./cloud-clock.ts";
import { cloudHomeConfiguration } from "./cloud-home.ts";
import { BOOT_CLOUD_SECRETS } from "./cloud-secrets-boot.ts";
import { DATA_DIR } from "./config.ts";
import { labelledCloudSignature } from "./devs-report-send.ts";

export const GOOGLE_SIGN_IN_CONFIG_PATH = "/api/google-sign-in";
/** Each route's signing label: a request signed for one route, or any other Admin route, is refused by the others. */
export const GOOGLE_SIGN_IN_LABELS = { config: "omb-google-sign-in-config-v1", start: "omb-google-sign-in-start-v1", token: "omb-google-sign-in-token-v1" } as const;
/** As long as the relay says its config may be cached (`max-age=300`). */
export const RELAY_CONFIG_FRESH_MS = 5 * 60_000;
const CONFIG_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;

/** What a personal Cloud signs its relay requests with. The secret came over the launcher's pipe (cloud-secrets.ts): it is
 * never in this process's environment, so no child, and no bot's box, can read it. */
export interface RelayAccess { admin: string; machineId: string; secret: string }

/** This server's access to the relay: only on a personal MausBot Cloud, null everywhere else. */
export function cloudRelayAccess(env: NodeJS.ProcessEnv = process.env, secrets: Readonly<Record<string, string>> = BOOT_CLOUD_SECRETS): RelayAccess | null {
  try {
    const home = cloudHomeConfiguration({ ...env, ...secrets });
    return home && home.role === "home" && !home.team ? { admin: home.adminOrigin.replace(/\/+$/, ""), machineId: home.machineId, secret: home.bootstrapSecret } : null;
  } catch {
    return null;
  }
}

/** MausBot's own Google app as the relay describes it. `services`: by the app's own service ids, full scope URLs. */
export interface BuiltInGoogleApp {
  clientId: string;
  issuer: string;
  /** This Cloud's own public callback, where the relay sends the browser after the owner's Continue. */
  returnTo: string;
  start: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  identityScopes: readonly string[];
  services: Readonly<Record<string, readonly string[]>>;
}

/** An https address, or http on this computer's loopback (a test's fake relay). */
const httpsOrFake = (value: string): boolean => {
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"));
  } catch {
    return false;
  }
};
const address = z.string().max(2048).refine(httpsOrFake);
const configSchema = z.object({
  ready: z.literal(true),
  clientId: z.string().min(1).max(512),
  issuer: address,
  returnTo: address,
  start: address,
  tokenEndpoint: address,
  revocationEndpoint: address,
  identityScopes: z.array(z.string().min(1).max(256)).max(16).default(["openid", "email"]),
  services: z.array(z.object({ id: z.string().min(1).max(64), scopes: z.array(z.string().min(1).max(256)).max(32) })).max(64),
});
const cacheSchema = z.object({ v: z.literal(1), admin: z.string(), machineId: z.string(), app: z.unknown() });

/** The relay's answer as this app uses it, or null for anything else. The start and token addresses must be the relay's own
 * (the token route receives every refresh token), and the return must be a callback path. Services the app doesn't know are
 * left out. */
export function parseRelayConfig(body: unknown, admin: string, known: readonly string[]): BuiltInGoogleApp | null {
  const parsed = configSchema.safeParse(body);
  if (!parsed.success) return null;
  const { data } = parsed;
  if (new URL(data.start).origin !== admin || new URL(data.tokenEndpoint).origin !== admin) return null;
  if (new URL(data.returnTo).pathname !== "/mcp-oauth/callback") return null;
  const services = Object.fromEntries(data.services.filter((service) => known.includes(service.id)).map((service) => [service.id, service.scopes]));
  return {
    clientId: data.clientId, issuer: data.issuer, returnTo: data.returnTo, start: data.start, tokenEndpoint: data.tokenEndpoint,
    revocationEndpoint: data.revocationEndpoint, identityScopes: data.identityScopes, services,
  };
}

/** A request to the relay, signed as the Admin's `googleSignInSignature` checks: the route's label, this Cloud's machine, a
 * timestamp on the Admin's clock, a nonce used once, and the body's hash. Sent from the server, never with a browser's
 * Origin or Sec-Fetch-Site, which the relay refuses. */
async function signedFetch(access: RelayAccess, url: string, label: string, init: { method: "GET" | "POST"; body?: string; type?: string; timeoutMs: number }, fetcher: typeof fetch): Promise<Response> {
  const body = init.body ?? "";
  const timestamp = cloudSignedTimestamp(), nonce = randomBytes(18).toString("base64url");
  return fetcher(url, {
    method: init.method,
    headers: {
      accept: "application/json", ...(init.type ? { "content-type": init.type } : {}),
      "x-omb-cloud-machine": access.machineId, "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
      "x-omb-cloud-signature": `v1=${labelledCloudSignature(label, access.secret, access.machineId, timestamp, nonce, body)}`,
    },
    ...(init.method === "POST" ? { body } : {}),
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(init.timeoutMs),
  });
}

async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (text.length > MAX_ANSWER_BYTES) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Answers that mean this Cloud can't use the relay at all now: not set up, a Team Cloud, a plan whose services aren't on. A
 * signature the relay didn't accept (401 cloud_signature_invalid: a clock off for a moment) or a Cloud that isn't ready yet
 * (503 temporarily_unavailable) keeps the last good copy. */
const UNAVAILABLE = new Set(["not_set_up", "not_eligible", "subscription_inactive"]);

export interface BuiltInGoogleSource {
  /** The app as last known: never waits, and asks the relay again in the background once that is older than five minutes.
   * Always null off a personal Cloud, which never asks. */
  current(): BuiltInGoogleApp | null;
  /** The app, asked for again first when the copy is stale. A relay that can't be reached leaves the last good copy. */
  fresh(): Promise<BuiltInGoogleApp | null>;
  /** Google's authorize address for these services, from the relay's start, and the return it chose (this Cloud's own). */
  start(app: BuiltInGoogleApp, request: { services: readonly string[]; state: string; codeChallenge: string; loginHint?: string; consent: boolean }): Promise<{ url: string; returnTo: string }>;
  /** A code exchange or refresh through the relay's token route, signed; Google's answer comes back unchanged. */
  token(endpoint: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown>; retryAfter: string | null }>;
}

export function createBuiltInGoogleSource(options: {
  access: () => RelayAccess | null;
  /** Where the last good copy is kept between restarts; none in tests that want none. */
  file?: string | null;
  known: readonly string[];
  fetch?: typeof fetch;
  now?: () => number;
}): BuiltInGoogleSource {
  const now = options.now ?? Date.now;
  const fetcher = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  let app: BuiltInGoogleApp | null = null;
  let at = 0;
  let loaded = false;
  let pending: Promise<BuiltInGoogleApp | null> | null = null;

  const load = (access: RelayAccess) => {
    if (loaded) return;
    loaded = true;
    if (!options.file) return;
    try {
      const cached = cacheSchema.parse(JSON.parse(readFileSync(options.file, "utf8")));
      if (cached.admin !== access.admin || cached.machineId !== access.machineId || !cached.app) return;
      app = parseRelayConfig({ ready: true, ...(cached.app as object) }, access.admin, options.known);
    } catch { /* none kept yet, or unreadable: as if none */ }
  };
  const keep = (access: RelayAccess, next: BuiltInGoogleApp | null) => {
    app = next;
    at = now();
    if (!options.file) return;
    try {
      const body = next ? { ...next, services: Object.entries(next.services).map(([id, scopes]) => ({ id, scopes })) } : null;
      writeFileAtomic(options.file, `${JSON.stringify({ v: 1, admin: access.admin, machineId: access.machineId, app: body })}\n`);
    } catch { /* kept in memory all the same */ }
  };
  const ask = async (access: RelayAccess): Promise<BuiltInGoogleApp | null> => {
    try {
      const response = await signedFetch(access, `${access.admin}${GOOGLE_SIGN_IN_CONFIG_PATH}`, GOOGLE_SIGN_IN_LABELS.config, { method: "GET", timeoutMs: CONFIG_TIMEOUT_MS }, fetcher);
      const body = await boundedJson(response);
      if (response.ok) {
        const parsed = parseRelayConfig(body, access.admin, options.known);
        if (parsed) keep(access, parsed);
        else at = now();
      } else if (UNAVAILABLE.has(String(body.error))) {
        // The relay's own word that this Cloud can't use it now: the person's own app is the way in.
        keep(access, null);
      } else {
        at = now();
      }
    } catch {
      // Unreachable, offline or slow: keep the last good copy and ask again after the same wait.
      at = now();
    }
    return app;
  };
  const refresh = (access: RelayAccess) => {
    pending ??= ask(access).finally(() => { pending = null; });
    return pending;
  };
  const stale = () => now() - at >= RELAY_CONFIG_FRESH_MS;
  return {
    current() {
      const access = options.access();
      if (!access) return null;
      load(access);
      if (stale()) void refresh(access);
      return app;
    },
    async fresh() {
      const access = options.access();
      if (!access) return null;
      load(access);
      return stale() ? refresh(access) : app;
    },
    async start(started, request) {
      const access = options.access();
      if (!access) throw new RelayError(relayRefusal(503, "not_set_up"));
      let response: Response;
      try {
        response = await signedFetch(access, started.start, GOOGLE_SIGN_IN_LABELS.start, {
          method: "POST", type: "application/json", timeoutMs: REQUEST_TIMEOUT_MS,
          body: JSON.stringify({ services: request.services, state: request.state, codeChallenge: request.codeChallenge,
            ...(request.loginHint ? { loginHint: request.loginHint } : {}), ...(request.consent ? { consent: true } : {}) }),
        }, fetcher);
      } catch {
        throw new RelayError("MausBot's sign-in service can't be reached right now. Try again in a minute, or use your own Google app.");
      }
      const body = await boundedJson(response);
      if (response.ok && typeof body.url === "string" && typeof body.returnTo === "string" && httpsOrFake(body.url) && httpsOrFake(body.returnTo)
        && new URL(body.returnTo).pathname === "/mcp-oauth/callback") {
        return { url: new URL(body.url).toString(), returnTo: new URL(body.returnTo).toString() };
      }
      if (UNAVAILABLE.has(String(body.error))) keep(access, null);
      throw new RelayError(relayRefusal(response.status, body.error));
    },
    async token(endpoint, form) {
      const access = options.access();
      if (!access) return { status: 503, body: { error: "not_set_up" }, retryAfter: null };
      const response = await signedFetch(access, endpoint, GOOGLE_SIGN_IN_LABELS.token, {
        method: "POST", type: "application/x-www-form-urlencoded", body: new URLSearchParams(form).toString(), timeoutMs: REQUEST_TIMEOUT_MS,
      }, fetcher);
      return { status: response.status, body: await boundedJson(response), retryAfter: response.headers.get("retry-after") };
    },
  };
}

export const builtInGoogleCacheFile = () => join(DATA_DIR, "google-sign-in.json");

export class RelayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayError";
  }
}

/** The relay's own refusals, in words for the person. `stage`: its start, or the code exchange after Google's consent. */
export function relayRefusal(status: number, error: unknown, stage: "start" | "token" = "start"): string {
  if (error === "subscription_inactive" || status === 402) return "The Cloud's plan doesn't include MausBot's Google app right now. Use your own Google app instead.";
  if (error === "not_eligible") return "MausBot's Google app isn't available on a Team Cloud. Use your own Google app instead.";
  if (status === 429 || error === "slow_down") return "MausBot's sign-in service is busy. Wait a minute and try again.";
  if (error === "wrong_cloud") return "This Google sign-in was made on another Cloud. Connect Google again here.";
  if (error === "cloud_signature_invalid" || error === "not_set_up" || error === "browser_request_refused") return "MausBot's Google app isn't available right now. Use your own Google app instead.";
  // At the exchange: Google's answer named a scope the app was never offered (one granted to it earlier stays granted).
  if (error === "invalid_scope" && stage === "token") return "This sign-in included something MausBot's Google app isn't approved for. Remove MausBot at myaccount.google.com/permissions, then connect again.";
  if (error === "invalid_scope") return "MausBot's Google app doesn't offer one of the services that are on. Turn it off, or use your own Google app.";
  if (status >= 500) return "MausBot's sign-in service can't reach Google right now. Try again in a minute.";
  return "MausBot's sign-in service turned down this sign-in. Start again.";
}

/** Refreshes through the relay wait as long as it asked (429 or 503 with Retry-After), without signing anyone out. */
export class RelayBackoff {
  private readonly until = new Map<string, number>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }
  /** Still within the wait the relay asked for. */
  waiting(key: string): boolean {
    const until = this.until.get(key);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.until.delete(key);
    return false;
  }
  /** Keeps the wait a 429 or 503 answer asked for with Retry-After, in seconds (at most an hour); `any`: whatever answer asked
   * for one (MausBot's sign-in relay). An answer that names no wait leaves the next attempt free, as before. */
  note(key: string, status: number, retryAfter: string | null, any = false): void {
    const seconds = Number(retryAfter?.trim());
    if ((!any && status !== 429 && status !== 503) || !Number.isFinite(seconds) || seconds <= 0) return;
    this.until.set(key, this.now() + Math.min(seconds, 3600) * 1000);
  }
}
