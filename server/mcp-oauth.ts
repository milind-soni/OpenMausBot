// Engines never see this, only an Authorization header. Callbacks: one pending sign-in per server, state
// compared in constant time, single-valued parameters, and a listener that lives only until its last sign-in settles.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";

import type { McpServerSpec } from "./contracts.ts";
import { discoverMcpAuth, isMicrosoftIdentityIssuer, type McpAuthMetadata } from "./mcp-oauth-discovery.ts";
import { GOOGLE_ACCOUNT_KEY, GOOGLE_SIGN_IN, chosenGoogleServices, googleAnswer, googleClient, googleGranted, googleIssuerAuthorize, googleRequest, googleSendsResource, googleServiceGranted, googleServiceOf, isGoogleName, isRelayEndpoint, isRelayRecord, relayMetadata, type GoogleRequest, type GoogleSignIn } from "./mcp-oauth-google.ts";
import { RelayBackoff, RelayError, relayRefusal } from "./google-sign-in-relay.ts";
import { McpOAuthStore, type McpOAuthRecord } from "./mcp-oauth-store.ts"; import { SIGN_IN_LOCK_ERROR, type SignInLock, type SignInSeal } from "./mcp-oauth-sealed.ts"; import { USER_ERROR } from "./user-errors.ts";
import {
  httpsOrigin,
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_CLIENT_METADATA_PATH,
  mcpCallbackOrigin,
  mcpClientMetadataAnswer,
  mcpClientMetadataDocument,
  mcpClientMetadataUrl,
  type McpClientMetadataDocument,
} from "./mcp-client-metadata.ts";
import { publicMcpUrl } from "./mcp-public-url.ts";
export { MCP_OAUTH_CALLBACK_PATH, MCP_OAUTH_CLIENT_METADATA_PATH, mcpCallbackOrigin, mcpClientMetadataAnswer, mcpClientMetadataDocument, mcpClientMetadataUrl, type McpClientMetadataDocument };
import type { McpOAuthClientConfig } from "./mcp-registry.ts";
import { neverSent, postForm, tokensFrom, type ClientAuth, type TokenAuthMethod } from "./mcp-oauth-form.ts";

export type McpSignInPhase = "waiting" | "succeeded" | "failed" | "cancelled" | "expired";

export interface McpSignInStatus {
  phase: McpSignInPhase;
  flowId: string;
  authorizationUrl: string | null;
  expiresAt: string;
  message?: string;
  pasteBack?: boolean;
}

export interface McpSignInBrowser {
  remote: boolean;
  origin?: string | null;
}

export type McpOAuthFailure = "not-oauth" | "no-registration" | "port-busy";

export class McpOAuthError extends Error {
  readonly code: McpOAuthFailure;
  constructor(code: McpOAuthFailure, message: string) {
    super(message);
    this.name = "McpOAuthError";
    this.code = code;
  }
}

export type McpAuthState = "signed-in" | "needs-sign-in" | "none";

/** How a token refresh ended: a new token, refused for good (the sign-in ended), nothing could refresh an expired token, or
 * no answer from the authorization server. */
export type McpRefreshOutcome = "refreshed" | "rejected" | "expired" | "unreachable";
/** A server refused a sign-in's token on a real call: a refresh got a new one, the sign-in has ended, the server refused
 * a token renewed moments ago (the sign-in lacks something), or nothing could be learned. */
export type McpTokenRefusal = "refreshed" | "ended" | "again" | "unknown";

/** The owner of a sign-in started from a chat's Sign in card: any device that can see the card may follow it. */
export const cardOwner = (threadId: string, messageId: string) => `card:${threadId}:${messageId}`;

const DEFAULT_LIFETIME_MS = 5 * 60_000;
const REFRESH_MARGIN_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** A token a server refused is renewed at most this often: one refused right after a renewal is not an expired one. */
const REFUSED_RENEW_MS = 60_000;
const CALLBACK_PATH = MCP_OAUTH_CALLBACK_PATH;
const DISCARDED = "discarded";

/** A registration response is a small JSON document: read it through a cap, so a hostile or broken
 * authorization server cannot make the harness buffer an unbounded body before the size is known. */
const MAX_JSON_RESPONSE_BYTES = 1_000_000;
async function readJsonBounded(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_JSON_RESPONSE_BYTES) throw new Error("OAuth server response exceeded 1 MB");
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_RESPONSE_BYTES) throw new Error("OAuth server response exceeded 1 MB");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(text + decoder.decode());
}

/** The address a sign-in returns to. The connections to one server share it: every callback carries its own state. */
interface Listener {
  server: Server;
  port: number;
  flows: Set<Flow>;
  reserved: number;
}

interface Flow {
  owner: string;
  name: string;
  url: string;
  status: McpSignInStatus;
  state: string;
  verifier: string;
  redirectUri: string;
  client: ClientAuth;
  meta: McpAuthMetadata;
  listener: Listener | null;
  consumed: boolean;
  expiry: ReturnType<typeof setTimeout>;
  scopes: string[] | undefined;
}

interface StartingFlow {
  owner: string;
  url: string;
  browser: McpSignInBrowser;
  cancelled: boolean;
  promise: Promise<McpSignInStatus>;
  /** Added to the authorization request, for an authorization server that wants its own words (Google). */
  authorize?: Array<[string, string]>;
}

export class McpSignInError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(message: string, status: 400 | 404 | 409) {
    super(message);
    this.status = status;
    this.name = "McpSignInError";
  }
}

function preferredPort(url: string): number {
  let hash = 0x811c9dc5;
  for (const char of url) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 20_000 + (hash % 20_000);
}

/** The fixed port of a configured loopback return address, or null for any other address. */
function configuredLoopbackPort(value: string): number | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || url.pathname !== CALLBACK_PATH) return null;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return null;
    const port = Number(url.port);
    return port >= 1024 && port <= 65_535 ? port : null;
  } catch {
    return null;
  }
}

export function mcpOAuthRedirectUri(url: string): string {
  return `http://127.0.0.1:${preferredPort(url)}${CALLBACK_PATH}`;
}

/** RFC 8414 §2: an absent list means client_secret_basic. */
function tokenAuthMethod(meta: McpAuthMetadata, secret: string | undefined): TokenAuthMethod {
  if (!secret) return "none";
  const supported = meta.tokenEndpointAuthMethods;
  return !supported || supported.includes("client_secret_basic") || !supported.includes("client_secret_post")
    ? "client_secret_basic"
    : "client_secret_post";
}

/** RFC 7591 §2: a server whose list leaves out "none" can't sign in a public client, so ask it for a secret.
 * Ask to send it in the form where that's offered: some servers (INDmoney) refuse a Basic request with no client_id field. */
function registrationAuthMethod(meta: McpAuthMetadata): TokenAuthMethod {
  const supported = meta.tokenEndpointAuthMethods;
  if (!supported || supported.includes("none")) return "none";
  return supported.includes("client_secret_post") ? "client_secret_post" : "client_secret_basic";
}

/** RFC 8414 §2: an absent list means client_secret_basic, so only a list naming "none" signs in an app that proves no
 * secret: the published app ID, whose document carries none. */
function takesPublishedClient(meta: McpAuthMetadata): boolean {
  return meta.tokenEndpointAuthMethods?.includes("none") === true;
}
function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function sameSecret(actual: string, expected: string): boolean {
  return Buffer.byteLength(actual) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

/** RFC 8707 audience binding, left out where the authorization server refuses it and for the one Google sign-in. */
function resourceField(issuer: string | undefined, resource: string, key: string): { resource?: string } {
  return isMicrosoftIdentityIssuer(issuer) || !googleSendsResource(key) ? {} : { resource };
}

class RegistrationRefused extends Error {}

function registrationRefusal(response: Response, description: unknown): string {
  const reason = typeof description === "string" ? description.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  const retryAfter = response.headers.get("retry-after")?.trim().slice(0, 40);
  const wait = retryAfter ? ` It asked to wait: Retry-After ${/^\d+$/.test(retryAfter) ? `${retryAfter} seconds` : retryAfter}.` : "";
  if (!reason && !wait) return "This server would not register OpenMausBot for sign-in. Try again later.";
  return `This server would not register OpenMausBot for sign-in (HTTP ${response.status})${reason ? `: ${reason}` : "."}${wait} Try again later.`;
}

export class McpOAuthManager {
  private readonly store: McpOAuthStore;
  private readonly lifetimeMs: number;
  private readonly isOwnerLive: (owner: string) => boolean;
  private readonly flows = new Map<string, Flow>();
  private readonly listeners = new Map<number, Promise<Listener>>();
  private readonly starting = new Map<string, StartingFlow>();
  private readonly refreshing = new Map<string, Promise<{ token: string | null; outcome: McpRefreshOutcome | null }>>();
  private readonly renewedAfterRefusal = new Map<string, number>();
  private readonly backoff = new RelayBackoff();
  private readonly clients: (name: string, url: string) => McpOAuthClientConfig | undefined;
  private readonly clientMetadataOrigins: () => ReadonlyArray<string | null | undefined>;
  private readonly isPublicOrigin: (url: string) => Promise<boolean>;
  private readonly onSettled: (name: string, phase: McpSignInPhase, owner: string) => void;
  private readonly onRefresh: (name: string, outcome: McpRefreshOutcome) => void;
  private disposed = false;
  private firstSignInNeed: ((name: string, url: string) => void) | undefined;
  private readonly google: GoogleSignIn;

  /** `clients` is read when needed: an app's secret is never copied into this store. `onSettled` hears each sign-in end
   * once, except when the server shuts down. `onRefresh` hears how each refresh ended. `google`: the Google services
   * and app (a test's own fake Google). `seal`: where sign-ins are kept, when not where this server's own are. */
  constructor(options: {
    file: string; lifetimeMs?: number; clients?: (name: string, url: string) => McpOAuthClientConfig | undefined; isOwnerLive?: (owner: string) => boolean;
    /** This server's own public https address, where it publishes its app ID for a server that signs in apps by one. */
    clientMetadataOrigin?: () => string | null;
    /** Candidate https origins, in priority order, where this server may publish its app ID. */
    clientMetadataOrigins?: () => ReadonlyArray<string | null | undefined>;
    /** Whether an address is out on the public internet, where an authorization server fetches that published app ID. */
    isPublicOrigin?: (url: string) => Promise<boolean>;
    onSettled?(name: string, phase: McpSignInPhase, owner: string): void;
    onRefresh?(name: string, outcome: McpRefreshOutcome): void;
    google?: GoogleSignIn; seal?: SignInSeal;
  }) {
    this.store = new McpOAuthStore(options.file, options.seal);
    this.isOwnerLive = options.isOwnerLive ?? (() => true);
    this.onSettled = options.onSettled ?? (() => {});
    this.onRefresh = options.onRefresh ?? (() => {});
    this.lifetimeMs = options.lifetimeMs ?? DEFAULT_LIFETIME_MS;
    this.clients = options.clients ?? (() => undefined);
    this.clientMetadataOrigins = () => [...(options.clientMetadataOrigin ? [options.clientMetadataOrigin()] : []), ...(options.clientMetadataOrigins?.() ?? [])];
    this.isPublicOrigin = options.isPublicOrigin ?? ((url) => publicMcpUrl(url));
    this.google = options.google ?? GOOGLE_SIGN_IN;
  }

  /** Where an entry's sign-in is kept: a Google service's is the one Google sign-in (mcp-oauth-google.ts). */
  private keyOf(name: string, url: string): [string, string] {
    return googleServiceOf(this.google, name, url) ? [GOOGLE_ACCOUNT_KEY, this.google.accountUrl] : [name, url];
  }

  /** The sign-in in progress a Google service's card or route asks about by name: the Google one, unless one of its own runs. */
  private flowKey(name: string): string {
    return isGoogleName(this.google, name) && !this.flows.has(name) && !this.starting.has(name) ? GOOGLE_ACCOUNT_KEY : name;
  }

  /** Whom a sign-in's end and a refresh are told about: for the Google one, each service that is on. */
  private told(key: string): string[] {
    const names = key === GOOGLE_ACCOUNT_KEY ? chosenGoogleServices(this.google, this.clients).map((service) => service.name) : [];
    return names.length ? names : [key];
  }

  private recordClient(name: string, record: McpOAuthRecord): ClientAuth | null {
    if (!record.clientId) return null;
    if (!record.tokenAuth) return { id: record.clientId, method: "none" };
    if (record.clientSecret) return { id: record.clientId, secret: record.clientSecret, method: record.tokenAuth };
    const configured = name === GOOGLE_ACCOUNT_KEY ? googleClient(this.google, this.clients) : this.clients(name, record.url);
    return configured?.clientId === record.clientId && configured.clientSecret
      ? { id: record.clientId, secret: configured.clientSecret, method: record.tokenAuth }
      : null;
  }

  /** Why no sign-in can be kept now (the desktop app could not read its saved keys, or its sign-ins), or null. */
  get signInsLock(): SignInLock | null { return this.store.lock; }

  authState(name: string, url: string): McpAuthState {
    const service = googleServiceOf(this.google, name, url);
    const record = this.store.get(...this.keyOf(name, url));
    // A Google server answers without a sign-in but works for nobody: it needs one until Google granted its scopes.
    if (service) return record?.state === "signed-in" && record.tokens && googleServiceGranted(this.google, service, record) ? "signed-in" : "needs-sign-in";
    if (!record) return "none";
    return record.state === "signed-in" && record.tokens ? "signed-in" : "needs-sign-in";
  }

  /** Whether this entry is a Google service, which signs in with the one Google sign-in. */
  isGoogleService(name: string, url: string): boolean {
    return googleServiceOf(this.google, name, url) !== undefined;
  }

  /** The sign-in kept for an entry, with its tokens: only for moving it to the person's own Cloud, never for a route. */
  signInRecord(name: string, url: string): McpOAuthRecord | undefined {
    return this.store.get(...this.keyOf(name, url));
  }

  /** A sign-in moved here from the person's own computer, for the entry at this address. A sign-in this server already
   * has is kept, unless `replaces` says it is the one that computer moved here before (it refreshed there since). The
   * app's secret, when it has one, came with the entry itself. */
  adopt(name: string, url: string, record: McpOAuthRecord, replaces?: (current: McpOAuthRecord) => boolean): "adopted" | "kept" {
    [name, url] = this.keyOf(name, url);
    const current = this.store.get(name, url);
    if (current && this.authState(name, url) === "signed-in" && !replaces?.(current)) return "kept";
    this.cancelKey(name);
    this.store.put(name, { ...record, url, state: record.tokens ? "signed-in" : "needs-sign-in" });
    // The sign-in that was replaced brought its own token: the mark of the old one no longer means anything.
    this.store.forgetSpentRefresh(name);
    return "adopted";
  }

  /** Hears a server found to want a sign-in that this manager held nothing for, before that is recorded. */
  onFirstSignInNeed(listener: (name: string, url: string) => void): void {
    this.firstSignInNeed = listener;
  }

  markNeedsSignIn(name: string, url: string): void {
    [name, url] = this.keyOf(name, url);
    const { tokens: _dropped, ...rest } = this.store.get(name, url) ?? { url };
    this.store.put(name, { ...rest, url, state: "needs-sign-in" });
  }

  /** A probe that sent no credentials found that the server wants a sign-in this entry doesn't hold. Never touches a
   * sign-in (one may have landed while the probe ran), so unlike markNeedsSignIn it has no tokens to drop. Idempotent. */
  requireSignIn(name: string, url: string): void {
    if (this.authState(name, url) === "signed-in") return;
    const [key, keyUrl] = this.keyOf(name, url);
    const current = this.store.get(key, keyUrl);
    if (current?.state === "needs-sign-in" || (current && key !== name)) return;
    if (!current) this.firstSignInNeed?.(name, url);
    this.store.put(key, { ...current, url: keyUrl, state: "needs-sign-in" });
  }

  start(name: string, url: string, wwwAuthenticate?: string | null, owner = "loopback", browser: McpSignInBrowser = { remote: false }): Promise<McpSignInStatus> {
    // Refused before the person goes through the provider's consent: the tokens it issued could not be kept.
    const lock = this.store.lock;
    if (lock) return Promise.reject(Object.assign(new McpSignInError(USER_ERROR[SIGN_IN_LOCK_ERROR[lock]], 409), { errorKey: SIGN_IN_LOCK_ERROR[lock] }));
    [name, url] = this.keyOf(name, url);
    const current = this.flows.get(name);
    if (current?.status.phase === "waiting" && !this.isOwnerLive(current.owner)) {
      this.finish(current, "cancelled", "Your session ended. Start again.");
    }
    if (current?.status.phase === "waiting") {
      if (current.owner !== owner) return Promise.reject(new McpSignInError("A sign-in is already in progress in another browser.", 409));
      if (current.url === url) return Promise.resolve({ ...current.status });
    }
    const pending = this.starting.get(name);
    if (pending) {
      if (pending.owner !== owner || pending.url !== url || pending.cancelled) {
        return Promise.reject(new McpSignInError("A sign-in is still starting. Try again shortly.", 409));
      }
      return pending.promise;
    }
    const starting: StartingFlow = { owner, url, browser, cancelled: false, promise: undefined! };
    starting.promise = this.begin(name, url, starting, wwwAuthenticate).finally(() => this.starting.delete(name));
    this.starting.set(name, starting);
    return starting.promise;
  }

  /** The sign-in this owner is waiting on for a server, and whether it comes back to this computer's loopback listener. */
  waiting(name: string, owner: string): { loopback: boolean } | null {
    const flow = this.flows.get(this.flowKey(name));
    return flow?.owner === owner && flow.status.phase === "waiting" ? { loopback: flow.listener !== null } : null;
  }

  status(name: string, flowId: string, owner = "loopback"): McpSignInStatus | undefined {
    const flow = this.flows.get(this.flowKey(name));
    return flow && flow.owner === owner && flow.status.flowId === flowId ? { ...flow.status } : undefined;
  }

  cancelFlow(name: string, owner: string, flowId?: string): void {
    const flow = this.flows.get(this.flowKey(name));
    if (!flow || flow.owner !== owner || (flowId && flow.status.flowId !== flowId)) {
      throw new McpSignInError("This sign-in is no longer available in this browser. Start again.", 404);
    }
    this.finish(flow, "cancelled", "Sign-in cancelled.");
  }

  cancel(name: string): void {
    this.cancelKey(this.flowKey(name));
  }

  private cancelKey(name: string): void {
    const pending = this.starting.get(name);
    if (pending) pending.cancelled = true;
    const flow = this.flows.get(name);
    if (flow) this.finish(flow, "cancelled", "Sign-in cancelled.");
  }

  revokeOwner(owner: string): void {
    for (const pending of this.starting.values()) if (pending.owner === owner) pending.cancelled = true;
    for (const flow of this.flows.values()) {
      if (flow.owner === owner) this.finish(flow, "cancelled", "Sign-in cancelled because your session ended.");
    }
  }

  /** Parse the pasted URL locally; never request a user-supplied address. */
  async completeCallback(name: string, flowId: string, callbackUrl: string, owner = "loopback"): Promise<McpSignInStatus> {
    const flow = this.flows.get(this.flowKey(name));
    if (!flow || flow.owner !== owner || flow.status.flowId !== flowId) {
      throw new McpSignInError("This sign-in is no longer available in this browser. Start again.", 404);
    }
    let callback: URL;
    try {
      if (callbackUrl.length > 16_384) throw new Error("length");
      callback = new URL(callbackUrl);
    } catch {
      throw new McpSignInError("Paste the complete redirect URL from your browser's address bar.", 400);
    }
    await this.acceptCallback(flow, callback);
    return { ...flow.status };
  }

  /** The scheme is the redirect URI's: a proxy in front of this server may end TLS. */
  async publicCallback(host: string | undefined, search: string): Promise<{ status: number; text: string }> {
    const state = new URLSearchParams(search).get("state") ?? "";
    let match: Flow | undefined;
    for (const flow of this.flows.values()) {
      const expected = new URL(flow.redirectUri);
      if (!flow.listener && expected.host === host?.trim().toLowerCase() && sameSecret(state, flow.state)) match = flow;
    }
    if (!match) return { status: 400, text: "Invalid sign-in callback. Return to OpenMausBot and try again." };
    return this.answer(match, new URL(`${new URL(match.redirectUri).origin}${CALLBACK_PATH}${search.startsWith("?") ? search : ""}`));
  }

  /** Signs out here and ends the grant at the server: `held`, a record read before, when it is gone from here already.
   * False when the server could not be told (it is signed out here all the same). */
  async signOut(name: string, url: string, held?: McpOAuthRecord): Promise<boolean> {
    [name, url] = this.keyOf(name, url);
    this.cancelKey(name);
    const record = this.store.get(name, url) ?? held;
    this.store.delete(name);
    const token = record?.tokens?.refresh ?? record?.tokens?.access;
    if (!record?.revocationEndpoint || !token) return true;
    // Google's revocation takes the token alone; MausBot's own app has no secret here to prove anyway.
    const answer = await postForm(record.revocationEndpoint, { token }, isRelayRecord(this.google, name, record) ? undefined : this.recordClient(name, record) ?? undefined).catch(() => null);
    // A token the server no longer knows has nothing left to end (RFC 7009 section 2.2).
    return answer !== null && (answer.status < 300 || answer.body.error === "invalid_token");
  }

  /** Whether Google refuses every call made with the Google sign-in: kept until a call works or a new sign-in. */
  noteRefused(name: string, url: string, refused: boolean): void {
    [name, url] = this.keyOf(name, url);
    const record = this.store.get(name, url);
    if (name !== GOOGLE_ACCOUNT_KEY || !record || Boolean(record.refused) === refused) return;
    const { refused: _was, ...rest } = record;
    this.store.put(name, refused ? { ...rest, refused: "agent-app" } : rest);
  }

  /** Never revokes: a sign-in moved to the person's Cloud (`moved`) is forgotten here while it lives on there. */
  forget(name: string, moved = false): void {
    // The one Google sign-in goes with the last Google service that is on, not with each, or all at once when it moved.
    const keys = isGoogleName(this.google, name) && (moved || !chosenGoogleServices(this.google, this.clients).length) ? [name, GOOGLE_ACCOUNT_KEY] : [name];
    for (const key of keys) {
      this.cancelKey(key);
      this.flows.delete(key);
      this.store.delete(key);
    }
  }

  accessToken(name: string, url: string): Promise<string | null> {
    [name, url] = this.keyOf(name, url);
    const record = this.store.get(name, url);
    if (!record || record.state !== "signed-in" || !record.tokens) return Promise.resolve(null);
    const { tokens } = record;
    if (!tokens.expiresAt || tokens.expiresAt > Date.now() + REFRESH_MARGIN_MS) return Promise.resolve(tokens.access);
    return this.renew(name, record, false).then((renewed) => renewed.token);
  }

  /** When this sign-in ends for good: its token's expiry, when nothing can refresh it; null otherwise. */
  endsAt(name: string, url: string): number | null {
    [name, url] = this.keyOf(name, url);
    const record = this.store.get(name, url);
    if (!record || record.state !== "signed-in" || !record.tokens?.expiresAt) return null;
    return this.renewable(name, record) ? null : record.tokens.expiresAt;
  }

  /** The server refused this sign-in's token on a real call (HTTP 401): it is refreshed now, or, when nothing can refresh
   * it, the sign-in has ended. A token refused again right after a refresh is left as it is. */
  async tokenRefused(name: string, url: string): Promise<McpTokenRefusal> {
    // Per entry, not per sign-in: one Google service refusing says nothing yet about the others that share it.
    const entry = JSON.stringify([name, url]);
    [name, url] = this.keyOf(name, url);
    const record = this.store.get(name, url);
    if (!record || record.state !== "signed-in" || !record.tokens) return record?.state === "needs-sign-in" ? "ended" : "unknown";
    const renewed = this.renewedAfterRefusal.get(entry);
    if (renewed !== undefined && Date.now() - renewed < REFUSED_RENEW_MS) return "again";
    this.renewedAfterRefusal.set(entry, Date.now());
    const { outcome } = await this.renew(name, record, true);
    return outcome === "refreshed" ? "refreshed" : outcome === "rejected" || outcome === "expired" ? "ended" : "unknown";
  }

  dispose(): void {
    this.disposed = true;
    for (const pending of this.starting.values()) pending.cancelled = true;
    for (const flow of this.flows.values()) this.finish(flow, "cancelled", "Sign-in cancelled.");
    this.flows.clear();
    for (const opening of this.listeners.values()) {
      void opening.then((listener) => {
        listener.server.close();
        listener.server.closeIdleConnections();
      }).catch(() => undefined);
    }
    this.listeners.clear();
  }

  private renewable(name: string, record: McpOAuthRecord): boolean {
    return Boolean(record.tokens?.refresh && record.tokenEndpoint && this.recordClient(name, record));
  }

  /** One refresh at a time per server. `forced`: a server refused the token, so it is renewed whatever its expiry says, and
   * a token nothing can renew has ended. */
  private renew(name: string, record: McpOAuthRecord, forced: boolean): Promise<{ token: string | null; outcome: McpRefreshOutcome | null }> {
    const key = JSON.stringify([name, record]);
    const pending = this.refreshing.get(key);
    if (pending) return pending;
    const renewed = this.refresh(name, record, forced).then((result) => {
      if (result.outcome) {
        try { for (const each of this.told(name)) this.onRefresh(each, result.outcome); } catch (error) { console.error("mcp sign-in: onRefresh failed", error); }
      }
      return result;
    }).finally(() => this.refreshing.delete(key));
    this.refreshing.set(key, renewed);
    return renewed;
  }

  private async refresh(name: string, record: McpOAuthRecord, forced: boolean): Promise<{ token: string | null; outcome: McpRefreshOutcome | null }> {
    const tokens = record.tokens!;
    const stillValid = !forced && tokens.expiresAt !== undefined && tokens.expiresAt > Date.now();
    const client = this.recordClient(name, record);
    if (!tokens.refresh || !record.tokenEndpoint || !client) {
      if (stillValid) return { token: tokens.access, outcome: null };
      this.markNeedsSignIn(name, record.url);
      return { token: null, outcome: "expired" };
    }
    // A refresh token the server may already have rotated must never be presented again: such a server revokes the
    // whole grant when it sees one of them a second time. A token this server already sent is therefore spent, whatever
    // the answer was, and the sign-in ends rather than being refreshed a second time with it.
    // The mark lives in the store, not in memory: a restart must not present the token either.
    // MausBot's sign-in relay, when it asked to wait (Retry-After), is not asked again yet.
    const relay = isRelayRecord(this.google, name, record);
    if (relay && this.backoff.waiting(name)) return { token: stillValid ? tokens.access : null, outcome: "unreachable" };
    if (this.store.spentRefreshFor(name) === tokens.refresh) {
      this.markNeedsSignIn(name, record.url);
      return { token: null, outcome: "expired" };
    }
    // Remember it before the request leaves: if the answer is lost the server may have rotated it, and the next
    // attempt must not send it again.
    const sent = tokens.refresh;
    this.store.markSpentRefresh(name, sent);
    let answer: Awaited<ReturnType<typeof postForm>>;
    try {
      answer = await this.post(name, record.tokenEndpoint, {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh,
        ...resourceField(record.issuer, record.url, name),
      }, client);
    } catch (error) {
      // A connection that never opened sent nothing, so the token is still good. Any other lost answer keeps it spent,
      // because the server may have rotated it; but not through the relay, which keeps a replaced refresh token valid for
      // ten minutes, with Google that rarely rotates: there one dropped connection must not end the sign-in.
      if (relay || neverSent(error)) this.store.clearSpentRefresh(name, sent);
      if (!isDeepStrictEqual(this.store.get(name, record.url), record)) return { token: null, outcome: null };
      return { token: stillValid ? tokens.access : null, outcome: "unreachable" };
    }
    if (!isDeepStrictEqual(this.store.get(name, record.url), record)) return { token: null, outcome: null };
    if (answer.tooLarge && answer.status >= 200 && answer.status < 300) {
      const stillValidNow = !forced && tokens.expiresAt !== undefined && tokens.expiresAt > Date.now();
      return { token: stillValidNow ? tokens.access : null, outcome: "unreachable" };
    }
    const next = answer.status >= 200 && answer.status < 300 ? tokensFrom(answer.body, tokens, name === GOOGLE_ACCOUNT_KEY) : null;
    if (!next) {
      // Through MausBot's sign-in relay only Google's own invalid_grant ends a grant, and the relay's wrong_cloud (a sign-in
      // another Cloud received, which no retry can use here). Its other refusals are about this Cloud for now.
      const dead = relay ? answer.body.error === "invalid_grant" || answer.body.error === "wrong_cloud" : (answer.status === 400 || answer.status === 401)
        && (answer.body.error === "invalid_grant" || answer.body.error === "invalid_client");
      // The server answered without a token (busy, rate-limited, down for a moment): it issued nothing, so the token is
      // still good and the next attempt may present it.
      if (!dead) {
        this.store.clearSpentRefresh(name, sent);
        if (relay) this.backoff.note(name, answer.retryAfter);
        return { token: stillValid ? tokens.access : null, outcome: "unreachable" };
      }
      this.markNeedsSignIn(name, record.url);
      return { token: null, outcome: "rejected" };
    }
    // The server answered and kept the same refresh token: it is still valid (RFC 6749 section 6), so it may be
    // presented again later. A rotated token leaves its mark: the one that was sent is dead for good.
    if (next.refresh === sent) this.store.clearSpentRefresh(name, sent);
    this.store.put(name, { ...record, state: "signed-in", tokens: next });
    return { token: next.access, outcome: "refreshed" };
  }

  private async challenge(url: string): Promise<string | null> {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "OpenMausBot", version: "1" } } }),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      void response.body?.cancel().catch(() => {});
      return response.status === 401 ? response.headers.get("www-authenticate") : null;
    } catch {
      return null;
    }
  }

  /** A fresh client per sign-in: authorization servers prune idle clients, so a cached id goes stale. It asks to be
   * public when the server allows that; a server that issues a secret (Supabase) gets it back on every token request. */
  private async register(meta: McpAuthMetadata, redirectUri: string): Promise<ClientAuth> {
    if (!meta.registrationEndpoint) {
      throw new McpOAuthError("no-registration", meta.clientIdMetadataDocument
        ? !takesPublishedClient(meta)
          ? "This server signs in apps by a published app ID (a client ID metadata document), and its token endpoint asks for a client secret, which a published app ID cannot prove. Add that app's client ID and secret under Sign-in app."
          : "This server signs in apps by a published app ID (a client ID metadata document), which needs this server to answer at a public https address. Give it one, or add that app's client ID under Sign-in app."
        : "This server only signs in apps registered with it in advance. Edit the server and add that app's client ID under Sign-in app.");
    }
    const response = await fetch(meta.registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "OpenMausBot",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: registrationAuthMethod(meta),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const parsed: unknown = await readJsonBounded(response).catch(() => null);
    const body = (parsed && typeof parsed === "object" ? parsed : {}) as {
      client_id?: unknown;
      client_secret?: unknown;
      token_endpoint_auth_method?: unknown;
      error_description?: unknown;
    };
    if (!response.ok || typeof body.client_id !== "string" || !body.client_id) {
      throw new RegistrationRefused(registrationRefusal(response, body.error_description));
    }
    if (typeof body.client_secret !== "string" || !body.client_secret) return { id: body.client_id, method: "none" };
    const issued = body.token_endpoint_auth_method;
    const method = issued === "client_secret_basic" || issued === "client_secret_post" ? issued : tokenAuthMethod(meta, body.client_secret);
    return { id: body.client_id, secret: body.client_secret, method, registered: true };
  }

  private async selectPublishedClientId(browserOrigin: string | null | undefined): Promise<string | null> {
    const seen = new Set<string>();
    for (const origin of [browserOrigin, ...this.clientMetadataOrigins()]) {
      const publishedUrl = mcpClientMetadataUrl(origin);
      if (!publishedUrl || seen.has(publishedUrl)) continue;
      seen.add(publishedUrl);
      if (await this.isPublicOrigin(publishedUrl)) return publishedUrl;
    }
    return null;
  }

  private async begin(name: string, url: string, starting: StartingFlow, wwwAuthenticate?: string | null): Promise<McpSignInStatus> {
    const previous = this.flows.get(name);
    if (previous) this.finish(previous, "cancelled", "Sign-in cancelled.");
    const held = name === GOOGLE_ACCOUNT_KEY ? this.store.get(name, url) : undefined;
    if (name === GOOGLE_ACCOUNT_KEY) await this.google.builtIn.fresh();
    const google = name === GOOGLE_ACCOUNT_KEY ? googleRequest(this.google, this.clients, held && { clientId: held.clientId, account: held.account, ...held.tokens }) : null;
    if (google && "error" in google) {
      throw google.error === "nothing-on"
        ? new McpSignInError("Turn on a Google service first.", 409)
        : new McpOAuthError("no-registration", "Set up your own Google app on the Google card in Plugins first.");
    }
    // Google answers without a sign-in, so it sends no challenge to discover from: its service's own documents name it. For
    // MausBot's own Google app the relay's config names everything instead (google-sign-in-relay.ts).
    const meta = google?.relay ? relayMetadata(google.relay.app, url) : google ? await discoverMcpAuth(google.discoveryUrl, null) : await discoverMcpAuth(url, wwwAuthenticate ?? await this.challenge(url));
    if (!meta) throw new McpOAuthError("not-oauth", "This server does not offer an OAuth sign-in. Add its token as a header instead.");
    starting.authorize = google?.authorize ?? (this.google.issuer(meta.issuer) ? googleIssuerAuthorize : undefined);
    const configured = google ? google.client : this.clients(name, url);
    const registered = configured?.clientId ? { ...configured, clientId: configured.clientId } : undefined;
    const scopes = configured?.scopes?.length ? configured.scopes : meta.scopes;
    /** An authorization server that signs in apps by a published app ID fetches this server's document instead of
     * registering it: the same address a remote browser returns to, or this server's own public address for a loopback
     * sign-in, which the document lists. That document proves no secret, so a server whose list leaves out "none" gets
     * a registered app instead; and it is fetched from the internet, so an address only this network reaches does too. */
    const published = registered || !meta.clientIdMetadataDocument || !takesPublishedClient(meta)
      ? null
      : await this.selectPublishedClientId(starting.browser.origin);

    /** An app with a configured return address always returns there: it is the one address the provider has registered,
     * and the only one a browser on another computer can reach. A public https address is completed by the public route,
     * so no listener runs; a fixed loopback port listens on exactly that port. */
    if (registered?.redirectUri) {
      const client: ClientAuth = {
        id: registered.clientId,
        ...(registered.clientSecret ? { secret: registered.clientSecret } : {}),
        method: tokenAuthMethod(meta, registered.clientSecret),
      };
      const loopback = configuredLoopbackPort(registered.redirectUri);
      if (loopback !== null) {
        const listener = await this.listener(loopback, true);
        try {
          const flow = this.open(name, url, starting, meta, registered.redirectUri, client, listener, scopes);
          listener.reserved -= 1;
          listener.flows.add(flow);
          return { ...flow.status };
        } catch (error) {
          listener.reserved -= 1;
          this.closeListener(listener);
          throw error;
        }
      }
      return { ...this.open(name, url, starting, meta, registered.redirectUri, client, null, scopes).status };
    }

    // MausBot's own Google app (only on a personal Cloud): the relay sends the browser on to this Cloud's own public callback.
    if (google?.relay) return this.relayed(name, url, starting, meta, google.client.clientId, scopes, google.relay);
    if (!registered && starting.browser.remote && starting.browser.origin) {
      const redirectUri = `${published ? new URL(published).origin : (httpsOrigin(starting.browser.origin) ?? starting.browser.origin)}${CALLBACK_PATH}`;
      let client: ClientAuth | null = published ? { id: published, method: "none" } : null;
      if (!client) {
        try {
          client = await this.register(meta, redirectUri);
        } catch (error) {
          if (!(error instanceof RegistrationRefused)) throw error;
        }
      }
      if (client) return { ...this.open(name, url, starting, meta, redirectUri, client, null, scopes).status };
    }

    const listener = await this.listener(preferredPort(url), registered !== undefined);
    try {
      const redirectUri = `http://127.0.0.1:${listener.port}${CALLBACK_PATH}`;
      const client: ClientAuth = registered
        ? { id: registered.clientId, ...(registered.clientSecret ? { secret: registered.clientSecret } : {}), method: tokenAuthMethod(meta, registered.clientSecret) }
        : published
          ? { id: published, method: "none" }
          : await this.register(meta, redirectUri);
      const flow = this.open(name, url, starting, meta, redirectUri, client, listener, scopes);
      listener.reserved -= 1;
      listener.flows.add(flow);
      return { ...flow.status };
    } catch (error) {
      listener.reserved -= 1;
      this.closeListener(listener);
      throw error;
    }
  }

  /** MausBot's own Google app: Google's address comes from the relay's start, for this sign-in's own state and challenge,
   * returning to this Cloud's own callback. The flow is opened only with that address. */
  private async relayed(name: string, url: string, starting: StartingFlow, meta: McpAuthMetadata, clientId: string, scopes: string[] | undefined,
    relay: NonNullable<GoogleRequest["relay"]>): Promise<McpSignInStatus> {
    const prepared = { state: randomBytes(32).toString("base64url"), verifier: randomBytes(32).toString("base64url"), url: "" };
    try {
      const started = await this.google.builtIn.start({ services: relay.services, state: prepared.state,
        codeChallenge: createHash("sha256").update(prepared.verifier).digest("base64url"), consent: relay.consent, ...(relay.loginHint ? { loginHint: relay.loginHint } : {}) });
      return { ...this.open(name, url, starting, meta, started.returnTo, { id: clientId, method: "none" }, null, scopes, { ...prepared, url: started.url }).status };
    } catch (error) {
      if (!(error instanceof RelayError)) throw error;
      throw Object.assign(new McpSignInError(USER_ERROR[error.errorKey], 409), { errorKey: error.errorKey });
    }
  }

  /** A token request: through MausBot's sign-in relay, signed by this Cloud, for its own Google app; to the server otherwise. */
  private post(key: string, endpoint: string, form: Record<string, string>, client?: ClientAuth) {
    return key === GOOGLE_ACCOUNT_KEY && isRelayEndpoint(this.google, endpoint) ? this.google.builtIn.token(endpoint, form) : postForm(endpoint, form, client);
  }

  /** The address a sign-in returns to. The connections to one server share it: every callback carries its own state. */
  private async listener(port: number, registered: boolean): Promise<Listener> {
    const pending = this.listeners.get(port);
    if (pending) {
      const listener = await pending;
      listener.reserved += 1;
      return listener;
    }
    const opening = this.openListener(port);
    this.listeners.set(port, opening);
    let listener: Listener;
    try {
      listener = await opening;
    } catch {
      this.listeners.delete(port);
      if (registered) {
        throw new McpOAuthError("port-busy", `Port ${port} on this computer is in use, and sign-ins for this server's app return there. Close what is using it and try again.`);
      }
      listener = await this.openListener(0);
      this.listeners.set(listener.port, Promise.resolve(listener));
    }
    listener.reserved += 1;
    return listener;
  }

  private async openListener(port: number): Promise<Listener> {
    const server = createServer();
    try {
      await listen(server, port);
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("The sign-in listener could not start.");
      const listener: Listener = { server, port: address.port, flows: new Set(), reserved: 0 };
      server.on("request", (request, response) => void this.dispatch(listener, request, response));
      return listener;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  /** The callback belongs to the sign-in whose state it carries. */
  private dispatch(listener: Listener, request: IncomingMessage, response: ServerResponse): void {
    const state = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("state") ?? "";
    let match: Flow | undefined;
    for (const flow of listener.flows) if (sameSecret(state, flow.state)) match = flow;
    if (!match) {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      response.writeHead(400).end("Invalid sign-in callback. Return to OpenMausBot and try again.");
      return;
    }
    void this.callback(match, request, response);
  }

  /** A listener lives while a sign-in waits on it. */
  private release(flow: Flow): void {
    const listener = flow.listener;
    if (!listener) return;
    listener.flows.delete(flow);
    this.closeListener(listener);
  }

  private closeListener(listener: Listener): void {
    if (listener.flows.size || listener.reserved) return;
    this.listeners.delete(listener.port);
    listener.server.close();
    listener.server.closeIdleConnections();
  }

  private open(
    name: string, url: string, starting: StartingFlow, meta: McpAuthMetadata, redirectUri: string,
    client: ClientAuth, listener: Listener | null, scopes: string[] | undefined, prepared?: { state: string; verifier: string; url: string },
  ): Flow {
    if (starting.cancelled || !this.isOwnerLive(starting.owner)) throw new McpSignInError("Sign-in cancelled because the session or server changed.", 409);
    const state = prepared?.state ?? randomBytes(32).toString("base64url");
    const verifier = prepared?.verifier ?? randomBytes(32).toString("base64url");
    const authorize = new URL(meta.authorizationEndpoint);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", client.id);
    authorize.searchParams.set("redirect_uri", redirectUri);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
    authorize.searchParams.set("code_challenge_method", "S256");
    if (resourceField(meta.issuer, meta.resource, name).resource) authorize.searchParams.set("resource", meta.resource);
    if (scopes?.length) authorize.searchParams.set("scope", scopes.join(" "));
    for (const [key, value] of starting.authorize ?? []) authorize.searchParams.set(key, value);

    const status: McpSignInStatus = {
      phase: "waiting",
      flowId: randomUUID(),
      authorizationUrl: prepared?.url ?? authorize.toString(),
      expiresAt: new Date(Date.now() + this.lifetimeMs).toISOString(),
      ...(listener && starting.browser.remote ? { pasteBack: true } : {}),
    };
    const flow: Flow = {
      owner: starting.owner, name, url, status, state, verifier, redirectUri, client, meta, listener, consumed: false, scopes,
      expiry: setTimeout(() => this.finish(flow, "expired", "Sign-in expired. Start again."), this.lifetimeMs),
    };
    flow.expiry.unref();
    this.flows.set(name, flow);
    return flow;
  }

  private async callback(flow: Flow, request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "text/plain; charset=utf-8");
    response.setHeader("Referrer-Policy", "no-referrer");
    // A kept-alive connection would carry the next sign-in's callback here after the listener stopped accepting.
    response.setHeader("Connection", "close");
    let callback: URL;
    try {
      const expected = new URL(flow.redirectUri);
      if (request.headers.host !== expected.host || !request.url?.startsWith("/")) throw new Error("host");
      callback = new URL(request.url, flow.redirectUri);
    } catch {
      response.writeHead(400).end("Invalid sign-in callback. Return to OpenMausBot and try again.");
      return;
    }
    const answer = request.method === "GET"
      ? await this.answer(flow, callback)
      : { status: 400, text: "Invalid or expired sign-in. Return to OpenMausBot and try again." };
    response.writeHead(answer.status).end(answer.text);
  }

  /** Words fit for a plain page: never the code or the server's own text. */
  private async answer(flow: Flow, callback: URL): Promise<{ status: number; text: string }> {
    try {
      await this.acceptCallback(flow, callback);
      return flow.status.phase === "failed"
        ? { status: 400, text: `${flow.status.message} You can close this tab.` }
        : { status: 200, text: "Signed in. You can close this tab and return to OpenMausBot." };
    } catch (error) {
      return { status: error instanceof McpSignInError ? error.status : 400, text: "Invalid or expired sign-in. Return to OpenMausBot and try again." };
    }
  }

  private async acceptCallback(flow: Flow, callback: URL): Promise<void> {
    if (!this.isOwnerLive(flow.owner)) this.finish(flow, "cancelled", "Your session ended. Start again.");
    if (flow.status.phase === "waiting" && !flow.consumed && Date.now() >= Date.parse(flow.status.expiresAt)) {
      this.finish(flow, "expired", "Sign-in expired. Start again.");
    }
    if (flow.consumed || flow.status.phase !== "waiting" || this.flows.get(flow.name) !== flow) {
      throw new McpSignInError("This sign-in has ended or is already being completed. Start again if needed.", 409);
    }
    const expected = new URL(flow.redirectUri);
    const params = callback.searchParams;
    if (callback.origin !== expected.origin || callback.pathname !== expected.pathname
      || callback.username || callback.password || callback.hash
      || [...params.keys()].some((key) => params.getAll(key).length !== 1)
      || !sameSecret(params.get("state") ?? "", flow.state)
      || (params.has("iss") && params.get("iss") !== flow.meta.issuer)
      || !((params.get("code") && !params.has("error") && params.get("code")!.length <= 4096)
        || (params.get("error") && !params.has("code")))) {
      throw new McpSignInError("This redirect URL does not belong to the current sign-in. Copy the complete URL and try again.", 400);
    }
    flow.consumed = true;
    clearTimeout(flow.expiry);
    const failure = await this.complete(flow, params);
    if (failure === DISCARDED) throw new McpSignInError("This sign-in was cancelled. Start again.", 409);
    this.finish(flow, failure ? "failed" : "succeeded", failure ?? undefined);
  }

  private async complete(flow: Flow, params: URLSearchParams): Promise<string | null> {
    if (params.has("error")) return "Sign-in was not approved.";
    const code = params.get("code");
    if (!code || code.length > 4096) return "The sign-in did not return a code. Start again.";
    try {
      const answer = await this.post(flow.name, flow.meta.tokenEndpoint, {
        grant_type: "authorization_code",
        code,
        redirect_uri: flow.redirectUri,
        code_verifier: flow.verifier,
        ...resourceField(flow.meta.issuer, flow.meta.resource, flow.name),
      }, flow.client);
      // A Google sign-in that adds services keeps what this app held for the same account (mcp-oauth-google.ts).
      const google = flow.name === GOOGLE_ACCOUNT_KEY ? googleAnswer(answer.body, this.store.get(flow.name, flow.url), flow.client.id) : undefined;
      const kept = google?.kept;
      const issued = answer.status >= 200 && answer.status < 300 ? tokensFrom(answer.body, kept) : null;
      const tokens = issued && flow.name === GOOGLE_ACCOUNT_KEY ? { ...issued, scope: googleGranted(answer.body.scope, kept?.scope, flow.scopes ?? []) } : issued;
      if (!tokens) return flow.name === GOOGLE_ACCOUNT_KEY && isRelayEndpoint(this.google, flow.meta.tokenEndpoint) ? USER_ERROR[relayRefusal(answer.status, answer.body.error, "token")] : "The server did not accept this sign-in. Start again.";
      // Ended while the code was being spent: hand the tokens back rather than resurrect a sign-in. Never the sign-in this
      // one was adding to: Google would end that grant as well.
      if (!this.isOwnerLive(flow.owner)) this.finish(flow, "cancelled", "Your session ended. Start again.");
      if (this.flows.get(flow.name) !== flow || flow.status.phase !== "waiting") {
        if (flow.meta.revocationEndpoint && !kept) {
          void postForm(flow.meta.revocationEndpoint, { token: tokens.refresh ?? tokens.access }, flow.client).catch(() => undefined);
        }
        return DISCARDED;
      }
      this.store.put(flow.name, {
        url: flow.url,
        state: "signed-in",
        issuer: flow.meta.issuer,
        clientId: flow.client.id,
        ...(flow.client.registered && flow.client.secret ? { clientSecret: flow.client.secret } : {}),
        ...(flow.client.method !== "none" ? { tokenAuth: flow.client.method } : {}),
        redirectUri: flow.redirectUri,
        tokenEndpoint: flow.meta.tokenEndpoint,
        ...(flow.meta.revocationEndpoint ? { revocationEndpoint: flow.meta.revocationEndpoint } : {}),
        tokens,
        ...(google?.account ? { account: google.account } : {}),
      });
      return null;
    } catch {
      return "Could not reach the sign-in server. Start again.";
    }
  }

  private finish(flow: Flow, phase: McpSignInPhase, message?: string): void {
    if (flow.status.phase !== "waiting") return;
    clearTimeout(flow.expiry);
    this.release(flow);
    flow.status = { ...flow.status, phase, authorizationUrl: null, ...(message ? { message } : {}) };
    if (this.disposed) return;
    // A listener's fault must neither escape the expiry timer nor turn a sign-in already stored into a failed callback.
    try {
      for (const name of this.told(flow.name)) this.onSettled(name, phase, flow.owner);
    } catch (error) {
      console.error("mcp sign-in: onSettled failed", error);
    }
  }
}

const isUrlServer = (server: McpServerSpec): server is Extract<McpServerSpec, { url: string }> => "url" in server;

export function withoutPendingSignIn(
  servers: Record<string, McpServerSpec>,
  manager: McpOAuthManager,
): Record<string, McpServerSpec> {
  return Object.fromEntries(Object.entries(servers).filter(([name, server]) =>
    !isUrlServer(server) || manager.authState(name, server.url) !== "needs-sign-in"));
}

export async function withMcpSignIn(
  servers: Record<string, McpServerSpec>,
  manager: McpOAuthManager,
): Promise<Record<string, McpServerSpec>> {
  const entries = await Promise.all(Object.entries(withoutPendingSignIn(servers, manager)).map(
    async ([name, server]): Promise<[string, McpServerSpec] | null> => {
      if (!isUrlServer(server) || manager.authState(name, server.url) !== "signed-in") return [name, server];
      const token = await manager.accessToken(name, server.url);
      if (!token) return null;
      const headers = Object.fromEntries(Object.entries(server.headers).filter(([key]) => key.toLowerCase() !== "authorization"));
      return [name, { ...server, headers: { ...headers, Authorization: `Bearer ${token}` } }];
    },
  ));
  const out: Record<string, McpServerSpec> = {};
  for (const entry of entries) if (entry) out[entry[0]] = entry[1];
  return out;
}
