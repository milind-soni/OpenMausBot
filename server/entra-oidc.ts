import { createHash, randomBytes, randomUUID } from "node:crypto";
import { importJWK, jwtVerify, SignJWT, type JWTPayload } from "jose";
import { type EntraIdentity, type EntraOidcConfig } from "./entra-oidc-config.ts";

export const ENTRA_FLOW_COOKIE = "__Host-omb_entra_flow";
export const ENTRA_FLOW_TTL_MS = 10 * 60_000;
const DISCOVERY_CACHE_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const CLOCK_SKEW_SECONDS = 60;
const MAX_FLOWS = 1_000;
const MAX_FLOWS_PER_SOURCE = 10;
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const ENTRA_ADMIN_ROLE = "OpenMausBot.Admin";
export const ENTRA_MEMBER_ROLE = "OpenMausBot.Member";

type Metadata = { issuer: string; authorizationEndpoint: string; tokenEndpoint: string; jwksUri: string };
type Flow = { idHash: string; stateHash: string; nonce: string; verifier: string; source: string; createdAt: number; expiresAt: number; callbackUrl: string };
type VerificationKey = Awaited<ReturnType<typeof importJWK>>;
type CachedKeys = { at: number; keys: Map<string, VerificationKey> };

export type EntraFlowSubreason = "cookie_missing" | "cookie_shape" | "duplicate_parameter" | "provider_error" | "callback_shape" | "flow_not_found" | "flow_expired" | "state_mismatch";
export type EntraFlowDiagnostic = {
  subreason: EntraFlowSubreason;
  parameter?: "code" | "state" | "error" | "error_description" | "nonce" | "client_id" | "redirect_uri";
  providerError?: string;
};

export class EntraOidcError extends Error {
  readonly kind: "flow" | "provider" | "validation";
  readonly flowDiagnostic?: EntraFlowDiagnostic;
  constructor(kind: "flow" | "provider" | "validation", flowDiagnostic?: EntraFlowDiagnostic) {
    super(kind);
    this.name = "EntraOidcError";
    this.kind = kind;
    this.flowDiagnostic = flowDiagnostic;
  }
}

export interface EntraStart {
  authorizationUrl: string;
  flowCookie: string;
  expiresAt: number;
}
export interface EntraCallbackResult {
  user: EntraIdentity;
}

export interface EntraOidcOptions {
  config: EntraOidcConfig;
  fetchImpl?: typeof fetch;
  now?: () => number;
  random?: (bytes: number) => Buffer;
}

export class EntraOidc {
  private readonly config: EntraOidcConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly random: (bytes: number) => Buffer;
  private readonly flows = new Map<string, Flow>();
  private metadata: { at: number; value: Metadata } | null = null;
  private keys: CachedKeys | null = null;
  private readonly assertionIds = new Set<string>();

  constructor(options: EntraOidcOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? randomBytes;
  }

  private pruneFlows(): void {
    const now = this.now();
    for (const [key, flow] of this.flows) if (flow.expiresAt <= now) this.flows.delete(key);
  }

  async start(source: string): Promise<EntraStart> {
    this.pruneFlows();
    if (this.flows.size >= MAX_FLOWS || [...this.flows.values()].filter(flow => flow.source === source).length >= MAX_FLOWS_PER_SOURCE) throw new EntraOidcError("flow");
    const metadata = await this.discovery();
    const flowId = this.random(32).toString("base64url");
    const state = this.random(32).toString("base64url");
    const nonce = this.random(32).toString("base64url");
    const verifier = this.random(32).toString("base64url");
    const idHash = digest(flowId);
    const now = this.now();
    const flow: Flow = { idHash, stateHash: digest(state), nonce, verifier, source, createdAt: now, expiresAt: now + ENTRA_FLOW_TTL_MS, callbackUrl: this.config.callbackUrl };
    this.flows.set(idHash, flow);
    const url = new URL(metadata.authorizationEndpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      redirect_uri: this.config.callbackUrl,
      scope: "openid profile email",
      response_mode: "query",
      state,
      nonce,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    return { authorizationUrl: url.href, flowCookie: flowId, expiresAt: flow.expiresAt };
  }

  async callback(url: URL, flowCookie: string | undefined, _source: string): Promise<EntraCallbackResult> {
    if (!flowCookie) throw new EntraOidcError("flow", { subreason: "cookie_missing" });
    if (!/^[A-Za-z0-9_-]{43}$/.test(flowCookie)) throw new EntraOidcError("flow", { subreason: "cookie_shape" });
    for (const name of ["code", "state", "error", "error_description", "nonce", "client_id", "redirect_uri"] as const) {
      if (url.searchParams.getAll(name).length > 1) throw new EntraOidcError("flow", { subreason: "duplicate_parameter", parameter: name });
    }
    if (url.searchParams.has("error")) {
      const value = url.searchParams.get("error") ?? "";
      const providerError = /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : "unrecognized";
      throw new EntraOidcError("flow", { subreason: "provider_error", providerError });
    }
    const code = url.searchParams.get("code"), state = url.searchParams.get("state");
    if (!code || !state || code.length > 4_096 || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new EntraOidcError("flow", { subreason: "callback_shape" });
    const idHash = digest(flowCookie);
    const flow = this.flows.get(idHash);
    this.flows.delete(idHash);
    if (!flow) throw new EntraOidcError("flow", { subreason: "flow_not_found" });
    if (flow.expiresAt <= this.now()) throw new EntraOidcError("flow", { subreason: "flow_expired" });
    if (flow.stateHash !== digest(state)) throw new EntraOidcError("flow", { subreason: "state_mismatch" });
    const idToken = await this.exchange(code, flow);
    const claims = await this.validateIdToken(idToken, flow.nonce);
    if (!Array.isArray(claims.roles) || claims.roles.some(role => typeof role !== "string")) throw new EntraOidcError("validation");
    const recognized = claims.roles.filter(role => role === ENTRA_ADMIN_ROLE || role === ENTRA_MEMBER_ROLE);
    if (recognized.length !== 1) throw new EntraOidcError("validation");
    const profile = [claims.email, claims.preferred_username].find(value => typeof value === "string" && EMAIL.test(value) && value.length <= 320);
    const groups = Array.isArray(claims.groups) && claims.groups.length <= 200
      ? [...new Set(claims.groups.filter((group): group is string => typeof group === "string" && UUID.test(group)).map(group => group.toLowerCase()))]
      : undefined;
    return { user: {
      issuer: this.config.issuer, tid: this.config.tenantId, oid: claims.oid.toLowerCase(),
      ...(typeof profile === "string" ? { email: profile.trim().toLowerCase() } : {}),
      ...(groups ? { groups } : {}),
      role: recognized[0] === ENTRA_ADMIN_ROLE ? "admin" : "member",
    } };
  }

  private async fetchJson(url: string, init?: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch {
      throw new EntraOidcError("provider");
    }
    if (!response.ok) throw new EntraOidcError("provider");
    let text: string;
    try { text = await response.text(); } catch { throw new EntraOidcError("provider"); }
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new EntraOidcError("provider");
    try { return JSON.parse(text); } catch { throw new EntraOidcError("provider"); }
  }

  private microsoftEndpoint(value: unknown, expectedPath: string): string {
    if (typeof value !== "string") throw new EntraOidcError("validation");
    let url: URL;
    try { url = new URL(value); } catch { throw new EntraOidcError("validation"); }
    if (url.protocol !== "https:" || url.hostname !== "login.microsoftonline.com" || url.username || url.password || url.search || url.hash || url.pathname !== expectedPath) throw new EntraOidcError("validation");
    return url.href;
  }

  private async discovery(): Promise<Metadata> {
    if (this.metadata && this.now() - this.metadata.at < DISCOVERY_CACHE_MS) return this.metadata.value;
    const document = await this.fetchJson(`${this.config.issuer}/.well-known/openid-configuration`);
    const value = Object(document) as Record<string, unknown>;
    if (value.issuer !== this.config.issuer) throw new EntraOidcError("validation");
    const metadata: Metadata = {
      issuer: this.config.issuer,
      authorizationEndpoint: this.microsoftEndpoint(value.authorization_endpoint, `/${this.config.tenantId}/oauth2/v2.0/authorize`),
      tokenEndpoint: this.microsoftEndpoint(value.token_endpoint, `/${this.config.tenantId}/oauth2/v2.0/token`),
      jwksUri: this.microsoftEndpoint(value.jwks_uri, `/${this.config.tenantId}/discovery/v2.0/keys`),
    };
    this.metadata = { at: this.now(), value: metadata };
    return metadata;
  }

  private async loadKeys(refresh = false): Promise<Map<string, VerificationKey>> {
    if (!refresh && this.keys && this.now() - this.keys.at < DISCOVERY_CACHE_MS) return this.keys.keys;
    const metadata = await this.discovery();
    const document = await this.fetchJson(metadata.jwksUri);
    const list = (Object(document) as { keys?: unknown }).keys;
    if (!Array.isArray(list) || !list.length || list.length > 100) throw new EntraOidcError("validation");
    const keys = new Map<string, VerificationKey>();
    for (const entry of list) {
      const jwk = Object(entry) as Record<string, unknown>;
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string" || !jwk.kid || (jwk.alg !== undefined && jwk.alg !== "RS256") || (jwk.use !== undefined && jwk.use !== "sig") || keys.has(jwk.kid)) throw new EntraOidcError("validation");
      try { keys.set(jwk.kid, await importJWK(jwk, "RS256")); } catch { throw new EntraOidcError("validation"); }
    }
    this.keys = { at: this.now(), keys };
    return keys;
  }

  private async verificationKey(kid: string | undefined): Promise<VerificationKey> {
    if (!kid) throw new EntraOidcError("validation");
    let keys = await this.loadKeys();
    let key = keys.get(kid);
    if (!key) {
      keys = await this.loadKeys(true);
      key = keys.get(kid);
    }
    if (!key) throw new EntraOidcError("validation");
    return key;
  }

  private async validateIdToken(token: string, nonce: string): Promise<JWTPayload & { oid: string }> {
    let payload: JWTPayload;
    try {
      const key = await this.verificationKey(decodeHeaderKid(token));
      const verified = await jwtVerify(token, key, { algorithms: ["RS256"], issuer: this.config.issuer, audience: this.config.clientId, clockTolerance: CLOCK_SKEW_SECONDS, requiredClaims: ["exp", "iat", "nbf", "oid", "tid", "nonce"] });
      payload = verified.payload;
    } catch (error) {
      if (error instanceof EntraOidcError) throw error;
      throw new EntraOidcError("validation");
    }
    const now = Math.floor(this.now() / 1000);
    if (typeof payload.aud !== "string" || payload.aud !== this.config.clientId || payload.tid !== this.config.tenantId || typeof payload.oid !== "string" || !UUID.test(payload.oid) || payload.nonce !== nonce || (payload.azp !== undefined && payload.azp !== this.config.clientId)) throw new EntraOidcError("validation");
    if (typeof payload.iat !== "number" || typeof payload.nbf !== "number" || typeof payload.exp !== "number" || payload.iat > now + CLOCK_SKEW_SECONDS || payload.nbf > now + CLOCK_SKEW_SECONDS || payload.exp <= now - CLOCK_SKEW_SECONDS || payload.exp <= payload.iat || payload.iat < now - 24 * 3_600 - CLOCK_SKEW_SECONDS) throw new EntraOidcError("validation");
    return payload as JWTPayload & { oid: string };
  }

  private async exchange(code: string, flow: Flow): Promise<string> {
    const metadata = await this.discovery();
    const assertion = await this.clientAssertion();
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.callbackUrl,
      client_id: this.config.clientId,
      code_verifier: flow.verifier,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: assertion,
    });
    let document: unknown;
    try {
      document = await this.fetchJson(metadata.tokenEndpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form });
    } catch (error) {
      if (error instanceof EntraOidcError && error.kind === "provider") throw error;
      throw new EntraOidcError("provider");
    }
    const idToken = (Object(document) as { id_token?: unknown }).id_token;
    if (typeof idToken !== "string" || !idToken) throw new EntraOidcError("validation");
    return idToken;
  }

  private async clientAssertion(): Promise<string> {
    const now = this.now();
    if (now < Date.parse(this.config.certificate.validFrom) || now >= Date.parse(this.config.certificate.validTo)) throw new EntraOidcError("validation");
    const jti = randomUUID();
    if (this.assertionIds.has(jti)) throw new EntraOidcError("validation");
    this.assertionIds.add(jti);
    if (this.assertionIds.size > 1_000) this.assertionIds.delete(this.assertionIds.values().next().value!);
    const seconds = Math.floor(now / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: "RS256", typ: "JWT", x5t: this.config.x5t })
      .setIssuer(this.config.clientId)
      .setSubject(this.config.clientId)
      .setAudience(`https://login.microsoftonline.com/${this.config.tenantId}/oauth2/v2.0/token`)
      .setJti(jti)
      .setIssuedAt(seconds)
      .setNotBefore(seconds - CLOCK_SKEW_SECONDS)
      .setExpirationTime(seconds + 4 * 60)
      .sign(this.config.privateKey);
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function decodeHeaderKid(token: string): string | undefined {
  const part = token.split(".")[0];
  if (!part) return undefined;
  try {
    const header: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    const kid = (Object(header) as { kid?: unknown }).kid;
    return typeof kid === "string" ? kid : undefined;
  } catch {
    return undefined;
  }
}
