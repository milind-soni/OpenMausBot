import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";

import type { AutomationPersonalRequestContext, PersonalRequestContext } from "./contracts.ts";
import type { PersonalAutomationGrantStore } from "./personal-automation-grants.ts";
import { personKey } from "./person-key.ts";
import type { SessionRegistry, SessionRecord } from "./sessions.ts";

export const LITELLM_INSTANCE_ID = "litellm";
export const LITELLM_BASE_URL = "http://litellm.litellm.svc.cluster.local:4000/v1";
export const WONDERWORK_BROKER_BASE_URL = "http://wonderwork:8000";
const BROKER_PATH = "/internal/mausbot/litellm-key";
const BROKER_AUDIENCE = "wonderwork-mausbot-litellm-broker";
const TOKEN_TTL_SECONDS = 60;
const MAX_RESPONSE_BYTES = 64 * 1024;
const BROKER_TIMEOUT_MS = 8_000;

export interface EntraPrincipal {
  person: string;
  issuer: string;
  tenantId: string;
  objectId: string;
  sessionId: string;
}

export interface PersonalCredential {
  secret: string;
  baseUrl: string;
  keyId: string;
  updatedAt: number;
}

export class PersonalLiteLLMError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "PersonalLiteLLMError";
    this.status = status;
  }
}

const contextStorage = new AsyncLocalStorage<PersonalRequestContext>();
let revalidateActingPerson: ((context: PersonalRequestContext) => boolean) | undefined;

/** Helpers spawned by an attributed turn inherit this server-only context; unattributed background work has none. */
export function withPersonalRequest<T>(context: PersonalRequestContext | undefined, work: () => T): T {
  return context ? contextStorage.run(context, work) : work();
}

export function currentPersonalRequest(explicit?: PersonalRequestContext): PersonalRequestContext {
  const context = explicit ?? contextStorage.getStore();
  if (!context) throw new PersonalLiteLLMError(409, "Personal LiteLLM requires an interactive signed-in person or an explicit automation grant.");
  if (context.kind === "automation") {
    if (!/^(?:routine|webhook):[\w-]+$/.test(context.grantId)) throw new PersonalLiteLLMError(409, "Invalid personal automation grant reference.");
    return context;
  }
  if (!context.person) throw new PersonalLiteLLMError(409, "Personal LiteLLM requires an interactive signed-in person; unattended work is not allowed.");
  if ((context.threadId || context.generation) && (!context.threadId || !context.generation || revalidateActingPerson?.(context) !== true)) {
    throw new PersonalLiteLLMError(409, "The acting person changed or is no longer proven; personal LiteLLM stopped this request.");
  }
  return context;
}

type LiveSessions = Pick<SessionRegistry, "list" | "record">;

/** Resolve the hashed acting person back to one consistent, live Entra identity on every upstream request. */
export function liveEntraPrincipal(sessions: LiveSessions, person: string): EntraPrincipal {
  const matches = sessions.list().filter((session) => session.personId === person)
    .map((session) => sessions.record(session.id))
    .filter((session): session is SessionRecord => session !== null)
    .filter((session) => session.authMethod === "entra-oidc" && personKey(session) === person);
  if (!matches.length) throw new PersonalLiteLLMError(401, "Your Entra session ended. Sign in again to use personal LiteLLM.");
  const first = matches[0];
  if (!first.issuer || !first.tenantId || !first.objectId) throw new PersonalLiteLLMError(409, "This session has no verified Entra identity.");
  let issuer: URL;
  try { issuer = new URL(first.issuer); } catch { throw new PersonalLiteLLMError(409, "This session has an invalid Entra issuer."); }
  if (issuer.protocol !== "https:" || issuer.username || issuer.password || issuer.search || issuer.hash) {
    throw new PersonalLiteLLMError(409, "This session has an invalid Entra issuer.");
  }
  const identity = JSON.stringify([first.issuer, first.tenantId.toLowerCase(), first.objectId.toLowerCase()]);
  if (matches.some((session) => JSON.stringify([session.issuer, session.tenantId?.toLowerCase(), session.objectId?.toLowerCase()]) !== identity)) {
    throw new PersonalLiteLLMError(409, "Conflicting live Entra identities for this person; sign in again.");
  }
  return { person, issuer: first.issuer, tenantId: first.tenantId, objectId: first.objectId, sessionId: first.id };
}

const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** WonderWork PR15's WWMB token: a domain-separated key and exactly 60 seconds of service authority. */
export function wonderWorkServiceToken(secret: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  if (!secret) throw new PersonalLiteLLMError(503, "Personal credential service is not configured.");
  if (!Number.isSafeInteger(nowSeconds)) throw new Error("WWMB timestamp must be an integer");
  const derived = createHmac("sha256", Buffer.from(secret, "utf8")).update(Buffer.from("wonderwork-mausbot-litellm-broker-v1")).digest();
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "WWMB" }));
  const claims = b64url(JSON.stringify({
    iss: "mausbot", sub: "mausbot", aud: BROKER_AUDIENCE, scope: "litellm:read", iat: nowSeconds, exp: nowSeconds + TOKEN_TTL_SECONDS,
  }));
  const signed = `${header}.${claims}`;
  const tag = b64url(createHmac("sha256", derived).update(Buffer.from(signed, "ascii")).digest());
  return `${signed}.${tag}`;
}

const brokerResponseSchema = z.object({
  secret: z.string().min(1).max(16_384),
  baseUrl: z.string().url().max(2_048),
  keyId: z.string().min(1).max(200),
  updatedAt: z.number().int().nonnegative().finite(),
}).strict();

export async function readJsonLimited(response: Response, maxBytes: number, requireNoStore = false): Promise<unknown> {
  if (requireNoStore && !response.headers.get("cache-control")?.toLowerCase().includes("no-store")) {
    throw new PersonalLiteLLMError(502, "Personal credential service returned an unsafe cache policy.");
  }
  if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new PersonalLiteLLMError(502, "Upstream returned a non-JSON response.");
  }
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > maxBytes) throw new PersonalLiteLLMError(502, "Upstream JSON response exceeded the size limit.");
  if (!response.body) throw new PersonalLiteLLMError(502, "Upstream returned no JSON response body.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new PersonalLiteLLMError(502, "Upstream JSON response exceeded the size limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new PersonalLiteLLMError(502, "Upstream returned malformed JSON."); }
}

const responseJson = (response: Response) => readJsonLimited(response, MAX_RESPONSE_BYTES, true);

function brokerBase(raw: string | undefined): string {
  if (!raw) throw new PersonalLiteLLMError(503, "Personal credential service is not configured.");
  let url: URL;
  try { url = new URL(raw); } catch { throw new PersonalLiteLLMError(503, "Personal credential service has an invalid address."); }
  if (url.username || url.password || url.search || url.hash || url.href.replace(/\/+$/, "") !== WONDERWORK_BROKER_BASE_URL) {
    throw new PersonalLiteLLMError(503, `Personal credential service requires exactly ${WONDERWORK_BROKER_BASE_URL}.`);
  }
  return WONDERWORK_BROKER_BASE_URL;
}

function validId(value: string): boolean {
  return value.length > 0 && value.length <= 200 && [...value].every((character) => {
    const code = character.charCodeAt(0);
    return code > 31 && code !== 127;
  });
}

export interface BrokerAudit {
  requestId: string;
  person: string;
  keyId?: string;
  outcome: "resolved" | "refused";
  status: number;
  purpose: "interactive" | "routine" | "webhook";
  automationId?: string;
}

let configuredSessions: LiveSessions | null = null;
let configuredGrants: PersonalAutomationGrantStore | undefined;
let configuredAudit: ((entry: BrokerAudit) => void) | undefined;

/** Process configuration only: no key, token, credential or HTTP client is retained here. */
export function configurePersonalLiteLLM(sessions: LiveSessions, audit?: (entry: BrokerAudit) => void, revalidate?: (context: PersonalRequestContext) => boolean, grants?: PersonalAutomationGrantStore): void {
  configuredSessions = sessions;
  configuredAudit = audit;
  configuredGrants = grants;
  revalidateActingPerson = revalidate;
}

export function personalLiteLLMBroker(): WonderWorkLiteLLMBroker {
  if (!configuredSessions) throw new PersonalLiteLLMError(503, "Personal LiteLLM is not initialized.");
  return new WonderWorkLiteLLMBroker(configuredSessions, { audit: configuredAudit, grants: configuredGrants });
}

export function personalAutomationEnabled(): boolean {
  return process.env.PERSONAL_LITELLM_AUTOMATION_ENABLED === "true";
}

export class WonderWorkLiteLLMBroker {
  readonly #sessions: LiveSessions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #audit?: (entry: BrokerAudit) => void;
  readonly #grants?: PersonalAutomationGrantStore;

  constructor(sessions: LiveSessions, options: { fetch?: typeof fetch; now?: () => number; audit?: (entry: BrokerAudit) => void; grants?: PersonalAutomationGrantStore } = {}) {
    this.#sessions = sessions;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#audit = options.audit;
    this.#grants = options.grants;
  }

  async resolve(context: PersonalRequestContext, expectedBaseUrl = LITELLM_BASE_URL): Promise<PersonalCredential> {
    const request = currentPersonalRequest(context);
    const automation = request.kind === "automation" ? request as AutomationPersonalRequestContext : undefined;
    const purpose = automation ? automation.grantId.startsWith("webhook:") ? "webhook" as const : "routine" as const : "interactive" as const;
    const automationId = automation?.grantId.slice(automation.grantId.indexOf(":") + 1);
    const requestId = randomUUID();
    let principal: Omit<EntraPrincipal, "sessionId">;
    try {
      if (automation) {
        if (!personalAutomationEnabled()) throw new PersonalLiteLLMError(409, "Personal LiteLLM automation is disabled.");
        if (!this.#grants) throw new PersonalLiteLLMError(503, "Personal automation grants are not initialized.");
        const grant = this.#grants.resolve(automation.grantId);
        if (grant.grantId !== automation.grantId || grant.automationId !== automationId || grant.purpose !== purpose) throw new PersonalLiteLLMError(409, "Personal automation grant binding mismatch.");
        principal = grant;
      } else if (request.kind !== "automation") {
        principal = liveEntraPrincipal(this.#sessions, request.person);
      } else {
        throw new PersonalLiteLLMError(409, "Invalid personal credential context.");
      }
      assertPersonalIds(principal.tenantId, principal.objectId);
    } catch (error) {
      const status = error instanceof PersonalLiteLLMError ? error.status : (error as { status?: number }).status ?? 409;
      this.#audit?.({ requestId, person: "", outcome: "refused", status, purpose, ...(automationId ? { automationId } : {}) });
      if (error instanceof PersonalLiteLLMError) throw error;
      throw new PersonalLiteLLMError(status, error instanceof Error ? error.message : "Personal automation grant refused.");
    }
    try {
      const token = wonderWorkServiceToken(process.env.WONDERWORK_MAUSBOT_SERVICE_SECRET ?? "", Math.floor(this.#now() / 1000));
      const base = brokerBase(process.env.WONDERWORK_INTERNAL_URL);
      const response = await this.#fetch(`${base}${BROKER_PATH}`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(BROKER_TIMEOUT_MS),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ tenantId: principal.tenantId, objectId: principal.objectId, requestId }),
      });
      if (!response.ok) {
        const status = response.status === 404 ? 409 : response.status === 401 || response.status === 403 ? 503
          : response.status === 409 ? 409 : response.status === 429 || response.status >= 500 ? 503 : 502;
        const message = status === 409 ? "Connect an active personal LiteLLM key in WonderWork, or repair its Entra identity binding."
          : status === 503 ? "Personal credential service is temporarily unavailable; retry."
            : "Personal credential service refused the request.";
        throw new PersonalLiteLLMError(status, message);
      }
      const parsed = brokerResponseSchema.safeParse(await responseJson(response));
      if (!parsed.success) throw new PersonalLiteLLMError(502, "Personal credential service returned an invalid response.");
      let returned: URL;
      let expected: URL;
      try { returned = new URL(parsed.data.baseUrl); expected = new URL(expectedBaseUrl); }
      catch { throw new PersonalLiteLLMError(502, "Personal credential service returned an invalid LiteLLM address."); }
      const returnedUrl = returned.href.replace(/\/+$/, "");
      const expectedUrl = expected.href.replace(/\/+$/, "");
      const allowedProtocol = returned.protocol === "https:" || (returned.protocol === "http:" && returnedUrl === LITELLM_BASE_URL);
      if (!allowedProtocol || returned.username || returned.password || returned.search || returned.hash || returnedUrl !== expectedUrl) {
        throw new PersonalLiteLLMError(502, "Personal credential service returned an unexpected LiteLLM address.");
      }
      this.#audit?.({ requestId, person: principal.person, keyId: parsed.data.keyId, outcome: "resolved", status: 200, purpose, ...(automationId ? { automationId } : {}) });
      return parsed.data;
    } catch (error) {
      const status = error instanceof PersonalLiteLLMError ? error.status : 503;
      this.#audit?.({ requestId, person: principal.person, outcome: "refused", status, purpose, ...(automationId ? { automationId } : {}) });
      if (error instanceof PersonalLiteLLMError) throw error;
      throw new PersonalLiteLLMError(503, "Personal credential service is temporarily unavailable; retry.");
    }
  }
}

export function personalModelSelectionError(model: string): PersonalLiteLLMError {
  return new PersonalLiteLLMError(409, model
    ? "The saved model is not available to you. Choose a model from your own LiteLLM catalog."
    : "Choose a model from your own LiteLLM catalog before sending.");
}

export function assertPersonalIds(tenantId: string, objectId: string): void {
  if (!validId(tenantId) || !validId(objectId)) throw new PersonalLiteLLMError(409, "Invalid Entra identity.");
}
