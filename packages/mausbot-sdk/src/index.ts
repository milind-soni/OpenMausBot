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
  expiresAt: number;
  wait?: { event: string } | { until: number };
};
export type Status = "starting" | "running" | "operator_required" | "waiting" | "review" |
  "approved" | "executing" | "completed" | "failed" | "rejected" | "expired" | "cancelled";
export type Run = Scope & {
  id: string; createdAt: number; updatedAt: number; status: Status;
  decisionAt?: number; receipt?: string;
} & ({ kind: "message"; parentId?: string; reply?: string } | ({ kind: "action" } & Proposal));
export type Change = { cursor: number; runId: string; status: Status; at: number };
export type Connection = { endpoint: string; token: string; fetch?: typeof fetch };
export type Options = { signal?: AbortSignal };
export type Submission = Options & { idempotencyKey: string };

export class MausBotError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super("MausBot " + status + " (" + code + ")");
    this.name = "MausBotError";
    this.status = status;
    this.code = code;
  }
}

function segment(id: string) {
  if (!/^[\w-]{1,128}$/.test(id)) throw new TypeError("Invalid identifier");
  return id;
}

function transport({ endpoint, token, fetch: request = globalThis.fetch }: Connection) {
  const url = new URL(endpoint);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new TypeError("Use an HTTPS platform endpoint or loopback HTTP");
  }
  if (!token || !token.trim()) throw new TypeError("Missing platform token");
  const base = url.href.replace(/\/+$/, "");
  return async function call<T>(path: string, body?: object, options: Options = {}): Promise<T> {
    const headers = new Headers({ authorization: "Bearer " + token });
    if (body) headers.set("content-type", "application/json");
    if ("idempotencyKey" in options) {
      if (typeof options.idempotencyKey !== "string" || !options.idempotencyKey.trim()) throw new TypeError("Missing idempotency key");
      headers.set("idempotency-key", options.idempotencyKey);
    }
    const res = await request(base + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      redirect: "error", credentials: "omit", cache: "no-store", headers, signal: options.signal,
    });
    const value = await res.json().catch(() => null) as { error?: unknown } | null;
    if (!res.ok || !value) throw new MausBotError(res.status,
      typeof value?.error === "string" && /^[a-z_]{1,64}$/.test(value.error) ? value.error : "invalid_response");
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
    async *watch(after = 0, options: Options = {}): AsyncGenerator<Change> {
      while (!options.signal?.aborted) {
        const page = await events(after, { ...options, wait: 20 });
        for (const change of page.events) {
          after = change.cursor;
          yield change;
        }
      }
    },
    cancel: (id: string, options?: Options) => call<Run>("/runs/" + segment(id) + "/cancel", {}, options),
  };
}

type Message = { message: string; parentId?: string };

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
    createSession: (body: Scope & { permissions: Permission[]; ttlSeconds?: number }, options?: Options) =>
      call<Session & { token: string }>("/sessions", body, options),
    revokeSession: (id: string, options?: Options) =>
      call<{ revoked: true }>("/sessions/" + segment(id) + "/revoke", {}, options),
    send: (body: Scope & Message, options: Submission) => call<Run>("/runs", body, options),
    propose: (body: Scope & Proposal, options: Submission) => call<Run>("/proposals", body, options),
    publish: (body: { runId: string; event: string }, options: Submission) => call<Run>("/events", body, options),
    claim: (id: string, version: string, options: Submission) =>
      call<{ run: Run; acquired: boolean }>("/runs/" + segment(id) + "/claim", { version }, options),
    finish: (id: string, outcome: "completed" | "failed", receipt: string, options: Submission) =>
      call<Run>("/runs/" + segment(id) + "/finish", { outcome, receipt }, options),
  };
}
