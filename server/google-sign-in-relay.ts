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
// Security: a signed request goes only to this Cloud's own Admin (`access.admin`), whatever address a config or a sign-in
// names, so the bootstrap secret's signature never reaches another host. Google's own addresses (authorize, issuer, revoke)
// are fixed here, not taken from the config.
//
// The relay's config says whether the app is available and which services Google approved for it. It is kept in memory and
// in the data folder, so a short Admin outage never turns the card to "own app only" and a sign-in made with the built-in app
// keeps counting its services. The relay's word that this Cloud can't use it (not set up, plan, Team, or a signature it
// doesn't accept once the copy is stale) stops the card offering it; sign-ins already made keep working.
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
import type { UserErrorKey } from "./user-errors.ts";

export const GOOGLE_SIGN_IN_CONFIG_PATH = "/api/google-sign-in";
export const GOOGLE_SIGN_IN_TOKEN_PATH = "/api/google-sign-in/token";
export const MCP_CALLBACK_PATH = "/mcp-oauth/callback";
/** Each route's signing label: a request signed for one route, or any other Admin route, is refused by the others. */
export const GOOGLE_SIGN_IN_LABELS = { config: "omb-google-sign-in-config-v1", start: "omb-google-sign-in-start-v1", token: "omb-google-sign-in-token-v1" } as const;
/** As long as the relay says its config may be cached (`max-age=300`). */
export const RELAY_CONFIG_FRESH_MS = 5 * 60_000;
const CONFIG_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;

/** Google's own addresses for MausBot's app, fixed here (a test's fake Google names its own). */
export interface GoogleAddresses { issuer: string; authorizeOrigin: string; revoke: string }
export const GOOGLE_ADDRESSES: GoogleAddresses = { issuer: "https://accounts.google.com", authorizeOrigin: "https://accounts.google.com", revoke: "https://oauth2.googleapis.com/revoke" };

/** What a personal Cloud signs its relay requests with, and the public address it answers at. The secret came over the
 * launcher's pipe (cloud-secrets.ts): it is never in this process's environment, so no child, and no bot's box, can read it. */
export interface RelayAccess { admin: string; publicOrigin: string; machineId: string; secret: string }

/** This server's access to the relay: only on a personal MausBot Cloud, null everywhere else. */
export function cloudRelayAccess(env: NodeJS.ProcessEnv = process.env, secrets: Readonly<Record<string, string>> = BOOT_CLOUD_SECRETS): RelayAccess | null {
  try {
    const home = cloudHomeConfiguration({ ...env, ...secrets });
    return home && home.role === "home" && !home.team
      ? { admin: home.adminOrigin.replace(/\/+$/, ""), publicOrigin: home.publicOrigin.replace(/\/+$/, ""), machineId: home.machineId, secret: home.bootstrapSecret }
      : null;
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

const configSchema = z.object({
  ready: z.literal(true),
  clientId: z.string().min(1).max(512),
  returnTo: z.string().max(2048),
  start: z.string().max(2048),
  tokenEndpoint: z.string().max(2048),
  identityScopes: z.array(z.string().min(1).max(256)).max(16).default(["openid", "email"]),
  services: z.array(z.object({ id: z.string().min(1).max(64), scopes: z.array(z.string().min(1).max(256)).max(32) })).max(64),
});
const cacheSchema = z.object({ v: z.literal(1), admin: z.string(), machineId: z.string(), app: z.unknown() });

const exactly = (value: string, expected: string): boolean => {
  try { return new URL(value).toString() === new URL(expected).toString(); } catch { return false; }
};

/** The relay's answer as this app uses it, or null for anything else: its start and token routes exactly at this Cloud's
 * Admin (the token route receives every refresh token), and the return exactly this Cloud's own callback. Google's issuer
 * and revocation address are the fixed ones, whatever the config says. Services the app doesn't know are left out. */
export function parseRelayConfig(body: unknown, access: Pick<RelayAccess, "admin" | "publicOrigin">, known: readonly string[], google: GoogleAddresses = GOOGLE_ADDRESSES): BuiltInGoogleApp | null {
  const parsed = configSchema.safeParse(body);
  if (!parsed.success) return null;
  const { data } = parsed;
  if (!exactly(data.start, `${access.admin}/api/google-sign-in/start`) || !exactly(data.tokenEndpoint, `${access.admin}${GOOGLE_SIGN_IN_TOKEN_PATH}`)) return null;
  if (!exactly(data.returnTo, `${access.publicOrigin}${MCP_CALLBACK_PATH}`)) return null;
  const services = Object.fromEntries(data.services.filter((service) => known.includes(service.id)).map((service) => [service.id, service.scopes]));
  return {
    clientId: data.clientId, issuer: google.issuer, returnTo: `${access.publicOrigin}${MCP_CALLBACK_PATH}`, start: `${access.admin}/api/google-sign-in/start`,
    tokenEndpoint: `${access.admin}${GOOGLE_SIGN_IN_TOKEN_PATH}`, revocationEndpoint: google.revoke, identityScopes: data.identityScopes, services,
  };
}

/** A request to the relay, signed as the Admin's `googleSignInSignature` checks: the route's label, this Cloud's machine, a
 * timestamp on the Admin's clock, a nonce used once, and the hash of exactly the bytes sent. Only ever to this Cloud's own
 * Admin. Sent from the server, never with a browser's Origin or Sec-Fetch-Site, which the relay refuses. */
async function signedFetch(access: RelayAccess, path: string, label: string, init: { method: "GET" | "POST"; body?: string; type?: string; timeoutMs: number }, fetcher: typeof fetch): Promise<Response> {
  const body = Buffer.from(init.body ?? "", "utf8");
  const timestamp = cloudSignedTimestamp(), nonce = randomBytes(18).toString("base64url");
  return fetcher(`${access.admin}${path}`, {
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

/** Answers that mean this Cloud can't use the relay now: not set up, a Team Cloud, a plan whose services aren't on, or a
 * signature it doesn't accept (asked only once the kept copy is stale). A Cloud that isn't ready yet (503
 * temporarily_unavailable) and an unreachable Admin keep the last good copy. */
const UNAVAILABLE = new Set(["not_set_up", "not_eligible", "subscription_inactive", "cloud_signature_invalid"]);

export interface BuiltInGoogleSource {
  /** This Cloud's own Admin, the only host a signed request goes to; null off a personal Cloud. */
  admin(): string | null;
  /** The app as last known: never waits, and asks the relay again in the background once that is older than five minutes.
   * Always null off a personal Cloud, which never asks. */
  current(): BuiltInGoogleApp | null;
  /** The app, asked for again first when the copy is stale. A relay that can't be reached leaves the last good copy. */
  fresh(): Promise<BuiltInGoogleApp | null>;
  /** On a personal Cloud, the relay said it can't serve this Cloud now: the card says MausBot's Google app isn't available. */
  refused(): boolean;
  /** Google's authorize address for these services, from the relay's start: checked to be Google's own, returning to this
   * Cloud's own callback. */
  start(request: { services: readonly string[]; state: string; codeChallenge: string; loginHint?: string; consent: boolean }): Promise<{ url: string; returnTo: string }>;
  /** A code exchange or refresh through the relay's token route, signed; Google's answer comes back unchanged. Refused for
   * any address but this Cloud's own Admin's token route. */
  token(endpoint: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown>; retryAfter: string | null }>;
}

export function createBuiltInGoogleSource(options: {
  access: () => RelayAccess | null;
  /** Where the last good copy is kept between restarts; none in tests that want none. */
  file?: string | null;
  known: readonly string[];
  fetch?: typeof fetch;
  now?: () => number;
  google?: GoogleAddresses;
  /** How long a start or token request may take (ten seconds). */
  requestTimeoutMs?: number;
}): BuiltInGoogleSource {
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const fetcher = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const google = options.google ?? GOOGLE_ADDRESSES;
  let app: BuiltInGoogleApp | null = null;
  let at = 0;
  let loaded = false;
  let refused = false;
  let pending: Promise<BuiltInGoogleApp | null> | null = null;

  const load = (access: RelayAccess) => {
    if (loaded) return;
    loaded = true;
    if (!options.file) return;
    try {
      const cached = cacheSchema.parse(JSON.parse(readFileSync(options.file, "utf8")));
      if (cached.admin !== access.admin || cached.machineId !== access.machineId || !cached.app) return;
      app = parseRelayConfig({ ready: true, ...(cached.app as object) }, access, options.known, google);
    } catch { /* none kept yet, or unreadable: as if none */ }
  };
  const keep = (access: RelayAccess, next: BuiltInGoogleApp | null) => {
    app = next;
    at = now();
    refused = next === null;
    if (!options.file) return;
    try {
      const body = next ? { ...next, services: Object.entries(next.services).map(([id, scopes]) => ({ id, scopes })) } : null;
      writeFileAtomic(options.file, `${JSON.stringify({ v: 1, admin: access.admin, machineId: access.machineId, app: body })}\n`);
    } catch { /* kept in memory all the same */ }
  };
  const ask = async (access: RelayAccess): Promise<BuiltInGoogleApp | null> => {
    try {
      const response = await signedFetch(access, GOOGLE_SIGN_IN_CONFIG_PATH, GOOGLE_SIGN_IN_LABELS.config, { method: "GET", timeoutMs: CONFIG_TIMEOUT_MS }, fetcher);
      const body = await boundedJson(response);
      if (response.ok) {
        const parsed = parseRelayConfig(body, access, options.known, google);
        if (parsed) keep(access, parsed);
        else at = now();
      } else if (UNAVAILABLE.has(String(body.error))) {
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
    admin: () => options.access()?.admin ?? null,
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
    refused: () => options.access() !== null && refused,
    async start(request) {
      const access = options.access();
      if (!access) throw new RelayError(relayRefusal(503, "not_set_up"));
      let response: Response;
      try {
        response = await signedFetch(access, "/api/google-sign-in/start", GOOGLE_SIGN_IN_LABELS.start, {
          method: "POST", type: "application/json", timeoutMs: requestTimeoutMs,
          body: JSON.stringify({ services: request.services, state: request.state, codeChallenge: request.codeChallenge,
            ...(request.loginHint ? { loginHint: request.loginHint } : {}), ...(request.consent ? { consent: true } : {}) }),
        }, fetcher);
      } catch {
        throw new RelayError("serverError.googleSignIn.unreachable");
      }
      const body = await boundedJson(response);
      const returnTo = `${access.publicOrigin}${MCP_CALLBACK_PATH}`;
      if (response.ok && typeof body.url === "string" && typeof body.returnTo === "string" && exactly(body.returnTo, returnTo)) {
        try {
          const url = new URL(body.url);
          if (url.origin === google.authorizeOrigin && !url.username && !url.password) return { url: url.toString(), returnTo };
        } catch { /* not an address */ }
        throw new RelayError("serverError.googleSignIn.refused");
      }
      if (UNAVAILABLE.has(String(body.error))) keep(access, null);
      throw new RelayError(relayRefusal(response.status, body.error));
    },
    async token(endpoint, form) {
      const access = options.access();
      if (!access || !exactly(endpoint, `${access.admin}${GOOGLE_SIGN_IN_TOKEN_PATH}`)) return { status: 503, body: { error: "not_set_up" }, retryAfter: null };
      const response = await signedFetch(access, GOOGLE_SIGN_IN_TOKEN_PATH, GOOGLE_SIGN_IN_LABELS.token, {
        method: "POST", type: "application/x-www-form-urlencoded", body: new URLSearchParams(form).toString(), timeoutMs: requestTimeoutMs,
      }, fetcher);
      return { status: response.status, body: await boundedJson(response), retryAfter: response.headers.get("retry-after") };
    },
  };
}

export const builtInGoogleCacheFile = () => join(DATA_DIR, "google-sign-in.json");

/** A refusal the person reads: `key` names its words (user-errors.ts), which the app translates. */
export class RelayError extends Error {
  readonly errorKey: UserErrorKey;
  constructor(key: UserErrorKey) {
    super(key);
    this.name = "RelayError";
    this.errorKey = key;
  }
}

/** The relay's own refusals, as the key of the words for the person. `stage`: its start, or the code exchange after Google's
 * consent. */
export function relayRefusal(status: number, error: unknown, stage: "start" | "token" = "start"): UserErrorKey {
  if (error === "subscription_inactive" || status === 402) return "serverError.googleSignIn.plan";
  if (error === "not_eligible") return "serverError.googleSignIn.team";
  if (error === "wrong_cloud") return "serverError.googleSignIn.otherCloud";
  // The Admin rate-limited this Cloud, or the Cloud isn't ready on its side yet: busy, not Google.
  if (status === 429 || error === "slow_down" || (status === 503 && error === "temporarily_unavailable")) return "serverError.googleSignIn.busy";
  if (error === "cloud_signature_invalid" || error === "not_set_up" || error === "browser_request_refused") return "serverError.googleSignIn.unavailable";
  // At the exchange: Google's answer named a scope the app was never offered (one granted to it earlier stays granted).
  if (error === "invalid_scope" && stage === "token") return "serverError.googleSignIn.unapproved";
  if (error === "invalid_scope") return "serverError.googleSignIn.notOffered";
  if (status >= 500) return "serverError.googleSignIn.googleDown";
  return "serverError.googleSignIn.refused";
}

/** Refreshes through the relay wait as long as it asked (Retry-After on any refusal), without signing anyone out. Only for
 * MausBot's own Google app: every other server is retried as before. */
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
  /** Keeps the wait an answer asked for with Retry-After, in seconds (at most an hour). */
  note(key: string, retryAfter: string | null): void {
    const seconds = Number(retryAfter?.trim());
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.until.set(key, this.now() + Math.min(seconds, 3600) * 1000);
  }
}
