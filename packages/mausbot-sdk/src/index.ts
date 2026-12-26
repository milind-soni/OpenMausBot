import { patient } from "./patience.js";
import { sendable } from "./token.js";
export * from "./workflow.js";
export * from "./admin.js";

export type Permission = "read" | "chat" | "cancel" | "decide";
export type Scope = { subject: string; resource: string };
export type Session = Scope & { id: string; permissions: Permission[]; expiresAt: number };
export type Action = {
  name: string;
  input: Record<string, string | number | boolean | null>;
  version: string;
};
export type Proposal = {
  action: Action;
  nextSteps?: Action[];
  expiresAt: number;
  wait?: { event: string } | { until: number };
};
export type Status = "starting" | "running" | "operator_required" | "waiting" | "review" |
  "approved" | "executing" | "completed" | "failed" | "rejected" | "expired" | "cancelled";
/** Why a chat run failed. A newer server may send a code this version does not name: treat it as `internal`. */
export type RunFailure = "busy" | "usage_limit" | "spend_cap" | "engine_auth" | "engine_missing" | "model_unknown" | "provider_limit" | "timeout" | "internal" | (string & {});
export type Run = Scope & {
  id: string; createdAt: number; updatedAt: number; status: Status;
  decisionAt?: number; receipt?: string; receipts?: string[];
} & ({ kind: "message"; parentId?: string; reply?: string; delegation?: { target: string; sourceRunId: string };
  /** With `status` `failed`, for the backend key; a session reads only `busy` and `usage_limit`. Absent on an older server and on runs that failed there. */
  failure?: RunFailure } | ({ kind: "action" } & Proposal));
export type PlatformHealth = {
  status: "ok" | "degraded";
  alerts: string[];
  counts: Partial<Record<Status, number>>;
  total: number;
  pending: number;
  /** Runs that changed in the last 24 hours. Servers up to 0.1.219 don't say. */
  lastDay?: number;
  failedLastHour: number;
  oldestApprovedMs: number;
  oldestExecutingMs: number;
  workerIdleMs: number | null;
  backupAgeMs: number | null;
};
export type Change = { cursor: number; runId: string; status: Status; at: number };
export type Connection = { tenant?: string; endpoint: string; token: string; fetch?: typeof fetch };
export type Options = { signal?: AbortSignal };
export type Submission = Options & { idempotencyKey: string };

/** What to do about the refusals a first setup meets, one fixed sentence each. Nothing from the server's answer goes in. */
const WHAT_TO_DO: Readonly<Record<string, string>> = {
  unauthorized: "the key or session token is wrong, was replaced or has ended, or the bot was deleted or turned off. Check the endpoint and that the bot still exists, then use the current key or open a new session",
  paused: "this customer is paused on the server. Nothing runs, and nothing is lost, until an admin resumes it",
  tenant_mismatch: "this key was issued for another tenant. Send the tenant that came with it",
  unavailable: "the bot can't take calls now. Its AI must be Claude, Codex or one with an API key. If the server has just started, try again in a minute",
};

export class MausBotError extends Error {
  readonly status: number;
  readonly code: string;
  /** Seconds until the next try, when the server named them. */
  readonly retryAfter?: number;
  constructor(status: number, code: string, detail?: string, retryAfter?: number) {
    const words = detail ?? (Object.hasOwn(WHAT_TO_DO, code) ? WHAT_TO_DO[code] : undefined);
    super("MausBot " + status + " (" + code + ")" + (words ? ": " + words : ""));
    this.name = "MausBotError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** `Retry-After` in seconds. A proxy may send a date instead, which counts as none. */
const secondsIn = (header: string | null) => header && /^\d{1,9}$/.test(header) ? Number(header) : undefined;

function segment(id: string) {
  if (!/^[\w-]{1,128}$/.test(id)) throw new TypeError("Invalid identifier");
  return id;
}

const PLATFORM_PATH = /^\/hooks\/platform\/v1\/[\w-]{1,128}\/?$/;

function transport({ endpoint, tenant, token, fetch: request = globalThis.fetch }: Connection) {
  if (tenant !== undefined && !/^[A-Za-z0-9_-]{1,96}$/.test(tenant)) throw new TypeError("Invalid tenant");
  const url = new URL(endpoint);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new TypeError("Use an HTTPS platform endpoint or loopback HTTP");
  }
  if (!token || !token.trim()) throw new TypeError("Missing platform token");
  const authorization = "Bearer " + sendable(token);
  const base = url.href.replace(/\/+$/, "");
  return async function call<T>(path: string, body?: object, options: Options = {}): Promise<T> {
    const headers = new Headers({ authorization });
    if (tenant) headers.set("x-omb-tenant", tenant);
    if (body) headers.set("content-type", "application/json");
    if ("idempotencyKey" in options) {
      if (typeof options.idempotencyKey !== "string" || !options.idempotencyKey.trim()) throw new TypeError("Missing idempotency key");
      headers.set("idempotency-key", options.idempotencyKey);
    }
    const timeout = AbortSignal.timeout(35_000);
    const res = await request(base + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      redirect: "error", credentials: "omit", cache: "no-store", headers, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    const value = await res.json().catch(() => null) as { error?: unknown } | null;
    // A server from before the platform routes /hooks/platform/… to its ordinary webhooks, which know no such hook.
    if (res.status === 404 && value?.error === "Unknown webhook endpoint" && PLATFORM_PATH.test(url.pathname)) {
      throw new MausBotError(404, "platform_missing", "this MausBot server version has no platform: update the server");
    }
    if (!res.ok || !value) throw new MausBotError(res.status,
      typeof value?.error === "string" && /^[a-z_]{1,64}$/.test(value.error) ? value.error : "invalid_response",
      undefined, secondsIn(res.headers.get("retry-after")));
    return value as T;
  };
}

type Call = ReturnType<typeof transport>;

function observe(call: Call) {
  const events = (after = 0, options?: Options & { wait?: number }) => {
    if (!Number.isSafeInteger(after) || after < 0) throw new TypeError("Invalid cursor");
    return call<{ events: Change[] }>("/events?after=" + after + "&wait=" + (options?.wait ?? 0), undefined, options);
  };
  return {
    get: (id: string, options?: Options) => call<Run>("/runs/" + segment(id), undefined, options),
    list: (options?: Options) => call<{ runs: Run[] }>("/runs", undefined, options),
    events,
    /** Goes on by itself when the server has no place for one more, and through an outage of up to two minutes. */
    async *watch(after = 0, options: Options = {}): AsyncGenerator<Change> {
      const read = patient(options.signal);
      while (!options.signal?.aborted) {
        const page = await read(() => events(after, { ...options, wait: 20 }));
        for (const change of page.events) {
          if (options.signal?.aborted) return;
          after = change.cursor;
          yield change;
        }
      }
    },
    cancel: (id: string, options?: Options) => call<Run>("/runs/" + segment(id) + "/cancel", {}, options),
  };
}

type Message = { message: string; parentId?: string };

/** A read-only monitor receives aggregate health for a single installation. */
export function createMonitorClient(connection: Connection) {
  const call = transport(connection);
  return { health: (options?: Options) => call<PlatformHealth>("/health", undefined, options) };
}

/** Use a short-lived, resource-bound session from your backend. */
export function createSessionClient(connection: Connection) {
  const call = transport(connection);
  return {
    ...observe(call),
    send: (body: Message, options: Submission) => call<Run>("/runs", body, options),
    decide: (id: string, decision: "approve" | "reject", version: string, options?: Options) =>
      call<Run>("/runs/" + segment(id) + "/decision", { decision, version }, options),
  };
}

/** Backend only. Never deliver an installation credential to a browser. */
export function createPlatformClient(connection: Connection) {
  const call = transport(connection);
  return {
    ...observe(call),
    installation: (options?: Options) => call<{ id: string; tenant?: string }>("/installation", undefined, options),
    senders: (options?: Options) => call<{ senders: string[] }>("/senders", undefined, options),
    setSenders: (senders: string[], options?: Options) => call<{ senders: string[] }>("/senders", { senders }, options),
    delegate: (body: { target: string; sourceRunId: string; instruction: string }, options: Submission) =>
      call<Run>("/delegations", body, options),
    createSession: (body: Scope & { permissions: Permission[]; ttlSeconds?: number }, options?: Options) =>
      call<Session & { token: string }>("/sessions", body, options),
    revokeSession: (id: string, options?: Options) =>
      call<{ revoked: true }>("/sessions/" + segment(id) + "/revoke", {}, options),
    send: (body: Scope & Message, options: Submission) => call<Run>("/runs", body, options),
    propose: (body: Scope & Proposal, options: Submission) => call<Run>("/proposals", body, options),
    publish: (body: { runId: string; event: string }, options: Submission) => call<Run>("/events", body, options),
    work: (options: Options & { after?: number; wait?: number } = {}) => {
      const query = new URLSearchParams({ wait: String(options.wait ?? 0) });
      if (options.after !== undefined) query.set("after", String(options.after));
      return call<{ runs: Run[]; cursor: number; tenant?: string; installation: string }>("/work?" + query, undefined, options);
    },
    claim: (id: string, version: string, options: Submission & { step?: number }) =>
      call<{ run: Run; acquired: boolean }>("/runs/" + segment(id) + "/claim", { version, step: options.step }, options),
    finish: (id: string, outcome: "completed" | "failed", receipt: string, options: Submission & { step?: number }) =>
      call<Run>("/runs/" + segment(id) + "/finish", { outcome, receipt, step: options.step }, options),
  };
}

/** Resolve authenticated tenants from a backend-owned directory. There is no default installation. */
export function createTenantRouter(resolve: (tenant: string) => Promise<(Connection & { installation: string }) | undefined>) {
  return async (tenant: string, options?: Options) => {
    if (!tenant || !/^[A-Za-z0-9_-]{1,96}$/.test(tenant)) throw new TypeError("Invalid tenant");
    const target = await resolve(tenant);
    if (!target || (target.tenant !== undefined && target.tenant !== tenant)) throw new Error("Unknown tenant");
    const client = createPlatformClient({ ...target, tenant });
    const identity = await client.installation(options);
    if (identity.tenant !== tenant || identity.id !== target.installation) throw new Error("Installation mismatch");
    return client;
  };
}
