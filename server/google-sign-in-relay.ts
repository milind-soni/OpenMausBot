// MausBot's own Google app, through the sign-in relay on the Cloud Admin (the Admin's docs/google-sign-in.md). The app is a
// Google "Web application" client whose secret lives only on the Admin: the relay builds Google's authorize address, takes
// Google's return and sends the browser on to this server's own callback, and exchanges each code and refresh token. The
// app makes its own PKCE verifier and state as for any sign-in, and revokes at Google directly. A person's own Google app
// never comes here: it talks to Google directly (mcp-oauth-google.ts).
//
// The relay's config says whether the app exists and which services Google approved for it. It is fetched only for the
// Google card and the Google sign-in, carries nothing about the person, and is kept: in memory, and in the data folder,
// so a short Admin outage or a restart without the network never turns the card to "own app only", and a sign-in made
// with the built-in app keeps counting its services. Only the relay's own "not set up" answer clears it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { cloudHomeConfiguration } from "./cloud-home.ts";
import { DATA_DIR } from "./config.ts";
import { PRODUCTION_CLOUD_ORIGIN, STAGING_CLOUD_ORIGIN } from "./devs-report-send.ts";

export const GOOGLE_SIGN_IN_CONFIG_PATH = "/api/google-sign-in";
/** As long as the relay says its config may be cached (`max-age=300`). */
export const RELAY_CONFIG_FRESH_MS = 5 * 60_000;
const CONFIG_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;

/** MausBot's own Google app as the relay describes it. `services`: by the app's own service ids, full scope URLs. */
export interface BuiltInGoogleApp {
  clientId: string;
  issuer: string;
  start: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  identityScopes: readonly string[];
  services: Readonly<Record<string, readonly string[]>>;
  /** The relay may send Google's answer on to a Cloud's own https callback, not only to a loopback listener. */
  cloudReturn: boolean;
}

/** An https address, or http on this computer's loopback (a test's fake relay). */
const address = z.string().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"));
  } catch {
    return false;
  }
});
const configSchema = z.object({
  ready: z.literal(true),
  clientId: z.string().min(1).max(512),
  issuer: address,
  start: address,
  tokenEndpoint: address,
  revocationEndpoint: address,
  identityScopes: z.array(z.string().min(1).max(256)).max(16).default(["openid", "email"]),
  services: z.array(z.object({ id: z.string().min(1).max(64), scopes: z.array(z.string().min(1).max(256)).max(32) })).max(64),
  /** Where the relay may send Google's answer: "cloud" once a Cloud's own https callback is allowed. */
  returns: z.array(z.string().max(32)).max(8).default(["loopback"]),
});
const cacheSchema = z.object({ v: z.literal(1), origin: z.string(), at: z.number(), app: z.unknown() });

/** The relay's answer as this app uses it, or null for anything else. The start and token addresses must be the relay's own:
 * the token endpoint receives every refresh token. Services the app doesn't know are left out. */
export function parseRelayConfig(body: unknown, origin: string, known: readonly string[]): BuiltInGoogleApp | null {
  const parsed = configSchema.safeParse(body);
  if (!parsed.success) return null;
  const { data } = parsed;
  if (new URL(data.start).origin !== origin || new URL(data.tokenEndpoint).origin !== origin) return null;
  const services = Object.fromEntries(data.services.filter((service) => known.includes(service.id)).map((service) => [service.id, service.scopes]));
  return {
    clientId: data.clientId, issuer: data.issuer, start: data.start, tokenEndpoint: data.tokenEndpoint,
    revocationEndpoint: data.revocationEndpoint, identityScopes: data.identityScopes, services, cloudReturn: data.returns.includes("cloud"),
  };
}

/** The Admin this server belongs to: a Cloud's own, else the staging or production Cloud, as @devs reports go. */
export function relayOrigin(env: NodeJS.ProcessEnv = process.env): string {
  try {
    const home = cloudHomeConfiguration(env);
    if (home) return home.adminOrigin;
  } catch { /* a Cloud that can't start never asks */ }
  return env.OMB_CLOUD_STAGING === "1" ? STAGING_CLOUD_ORIGIN : PRODUCTION_CLOUD_ORIGIN;
}

async function boundedJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > MAX_ANSWER_BYTES) return null;
  try { return JSON.parse(text) as unknown; } catch { return null; }
}

export interface BuiltInGoogleSource {
  /** The app as last known: never waits, and asks the relay again in the background once that is older than five minutes. */
  current(): BuiltInGoogleApp | null;
  /** The app, asked for again first when the copy is stale. A relay that can't be reached leaves the last good copy. */
  fresh(): Promise<BuiltInGoogleApp | null>;
}

export function createBuiltInGoogleSource(options: {
  origin: string | (() => string);
  /** Where the last good copy is kept between restarts; none in tests that want none. */
  file?: string | null;
  known: readonly string[];
  fetch?: typeof fetch;
  now?: () => number;
}): BuiltInGoogleSource {
  const now = options.now ?? Date.now;
  const origin = () => (typeof options.origin === "function" ? options.origin() : options.origin).replace(/\/+$/, "");
  let app: BuiltInGoogleApp | null = null;
  let at = 0;
  let loaded = false;
  let pending: Promise<BuiltInGoogleApp | null> | null = null;

  const load = () => {
    if (loaded) return;
    loaded = true;
    if (!options.file) return;
    try {
      const cached = cacheSchema.parse(JSON.parse(readFileSync(options.file, "utf8")));
      if (cached.origin !== origin()) return;
      app = parseRelayConfig({ ready: true, ...(cached.app as object) }, cached.origin, options.known);
      // A copy from disk is asked about again at first use: the relay may have changed while this server was off.
      at = 0;
    } catch { /* none kept yet, or unreadable: as if none */ }
  };
  const keep = (next: BuiltInGoogleApp | null) => {
    app = next;
    at = now();
    if (!options.file) return;
    try {
      const body = next ? { ...next, services: Object.entries(next.services).map(([id, scopes]) => ({ id, scopes })) } : null;
      writeFileAtomic(options.file, `${JSON.stringify(body ? { v: 1, origin: origin(), at, app: body } : { v: 1, origin: origin(), at, app: null })}\n`);
    } catch { /* kept in memory all the same */ }
  };
  const ask = async (): Promise<BuiltInGoogleApp | null> => {
    const base = origin();
    try {
      const response = await (options.fetch ?? fetch)(`${base}${GOOGLE_SIGN_IN_CONFIG_PATH}`, {
        headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS),
      });
      const body = await boundedJson(response);
      if (response.ok) {
        const parsed = parseRelayConfig(body, base, options.known);
        if (parsed) keep(parsed);
        else at = now();
      } else if (response.status === 503 && (body as { error?: unknown } | null)?.error === "not_set_up") {
        // The relay's own word that there is no built-in app: the person's own app is the way in.
        keep(null);
      } else {
        at = now();
      }
    } catch {
      // Unreachable, offline or slow: keep the last good copy and ask again after the same wait.
      at = now();
    }
    return app;
  };
  const refresh = () => {
    pending ??= ask().finally(() => { pending = null; });
    return pending;
  };
  return {
    current() {
      load();
      if (now() - at >= RELAY_CONFIG_FRESH_MS) void refresh();
      return app;
    },
    async fresh() {
      load();
      return now() - at >= RELAY_CONFIG_FRESH_MS ? refresh() : app;
    },
  };
}

export const builtInGoogleCacheFile = () => join(DATA_DIR, "google-sign-in.json");

/** Google's authorize address for these services, from the relay's start: it adds the app's client and Google's own
 * parameters, and Google returns through the relay to `returnTo` with this sign-in's own state. */
export async function relayAuthorizeUrl(app: BuiltInGoogleApp, request: {
  services: readonly string[]; returnTo: string; state: string; codeChallenge: string; loginHint?: string; consent: boolean;
}): Promise<string> {
  let response: Response;
  try {
    response = await fetch(app.start, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ services: request.services, returnTo: request.returnTo, state: request.state, codeChallenge: request.codeChallenge,
        ...(request.loginHint ? { loginHint: request.loginHint } : {}), ...(request.consent ? { consent: true } : {}) }),
      redirect: "error",
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    });
  } catch {
    throw new RelayError("MausBot's sign-in service can't be reached right now. Try again in a minute, or use your own Google app.");
  }
  const body = await boundedJson(response) as { url?: unknown; error?: unknown } | null;
  if (response.ok && typeof body?.url === "string") {
    const url = new URL(body.url);
    if (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1")) return url.toString();
  }
  throw new RelayError(relayRefusal(response.status, body?.error));
}

export class RelayError extends Error {
  readonly status = 409 as const;
  constructor(message: string) {
    super(message);
    this.name = "RelayError";
  }
}

/** The relay's own refusals, in words for the person. `stage`: its start, or the code exchange after Google's consent. */
export function relayRefusal(status: number, error: unknown, stage: "start" | "token" = "start"): string {
  if (status === 429 || error === "slow_down") return "MausBot's sign-in service is busy. Wait a minute and try again.";
  if (error === "not_set_up") return "MausBot's Google app isn't available right now. Use your own Google app instead.";
  // At the exchange: Google's answer named a scope the app was never offered (one granted to it earlier stays granted).
  if (error === "invalid_scope" && stage === "token") return "This sign-in included something MausBot's Google app isn't approved for. Remove MausBot at myaccount.google.com/permissions, then connect again.";
  if (error === "invalid_scope") return "MausBot's Google app doesn't offer one of the services that are on. Turn it off, or use your own Google app.";
  if (error === "cloud_return_off") return "MausBot's sign-in service can't return to this Cloud. Start again: the sign-in will give you an address to paste back.";
  if (status >= 500) return "MausBot's sign-in service can't reach Google right now. Try again in a minute.";
  return "MausBot's sign-in service turned down this sign-in. Start again.";
}

/** Refreshes through the relay wait as long as it asked (429 with Retry-After), without signing anyone out. */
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
  /** Keeps the wait a 429 or 503 answer asked for with Retry-After, in seconds (at most an hour). An answer that names no
   * wait leaves the next attempt free, as before. */
  note(key: string, status: number, retryAfter: string | null): void {
    const seconds = Number(retryAfter?.trim());
    if ((status !== 429 && status !== 503) || !Number.isFinite(seconds) || seconds <= 0) return;
    this.until.set(key, this.now() + Math.min(seconds, 3600) * 1000);
  }
}
