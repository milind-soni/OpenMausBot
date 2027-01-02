import { z } from "zod";

import { SIGN_IN_SCHEMES } from "../../../shared/connector-accounts";

export interface InstallationRow {
  id: string;
  composio_user_id: string;
  /** Absent on a database that has not run migration 0004 yet. */
  shared_user_id?: string | null;
  session_id: string | null;
  /** The session_id known to be made with the apps' sandbox off. Absent on a database that has not run migration 0007 yet. */
  sandbox_off_session_id?: string | null;
  disabled_at: number | null;
  last_seen_at?: number;
}

/** The Composio user whose connected accounts the installation reaches: the one shared with it, else its own. */
export function actingUser(installation: Pick<InstallationRow, "composio_user_id" | "shared_user_id">) {
  return installation.shared_user_id ?? installation.composio_user_id;
}

/** The installation columns the app-event routes read. authenticate() leaves them out, so the
 *  rest of the Worker keeps working on a database that has not run migration 0002 yet. */
export interface EventInstallation {
  id: string;
  composio_user_id: string;
  shared_user_id?: string | null;
  cloud_machine_id: string | null;
  events_polled_at: number | null;
  poll_lease_id: string | null;
  poll_lease_until: number | null;
  triggers_swept_at: number | null;
}

export const DAY_MS = 86_400_000;
/** Owner decision: app events delivered per UTC day. A Cloud counts once an Admin-signed grant names it. */
export const DESKTOP_DAILY_EVENTS = 500;
export const CLOUD_DAILY_EVENTS = 2_000;
export const QUEUE_MAX_EVENTS = 1_000;
export const QUEUE_MAX_BYTES = 20 * 1024 * 1024;

export const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
export const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// Workers on the free plan get 50 subrequests per request, and the connected
// inventory runs two paginated sweeps back to back: 20 pages each leaves
// headroom for the session lookup.
export const MAX_CONNECTED_ACCOUNT_PAGES = 20;

export function eventLimits(installation: Pick<EventInstallation, "cloud_machine_id">) {
  const cloud = installation.cloud_machine_id !== null;
  return {
    plan: cloud ? "cloud" as const : "desktop" as const,
    eventsPerDay: cloud ? CLOUD_DAILY_EVENTS : DESKTOP_DAILY_EVENTS,
    queuedEvents: QUEUE_MAX_EVENTS,
    queuedBytes: QUEUE_MAX_BYTES,
  };
}

export function utcDay(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}

export async function eventInstallation(env: Env, id: string) {
  return env.DB.prepare("SELECT * FROM installations WHERE id = ?").bind(id).first<EventInstallation>();
}

export function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), { status, headers: { ...JSON_HEADERS, ...headers } });
}

/** For an installation over SESSION_LIMITER, which counts over the 60 seconds wrangler.jsonc gives it. */
export function tooManyRequests() {
  return json({ error: "too many connected-app requests" }, 429, { "retry-after": "60" });
}

export function utf8(value: string) {
  return new TextEncoder().encode(value);
}

export async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", utf8(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The registration limiter's key: the caller's address, an IPv6 one cut to the /64 one subscriber usually holds.
 * Security: never a header the caller chooses, such as its User-Agent, or each new value would be a fresh bucket. */
export function registrationKey(request: Request): Promise<string> {
  return sha256(addressBucket(request.headers.get("cf-connecting-ip") ?? "unknown"));
}

function addressBucket(ip: string): string {
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return ip;
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

/** The body's bytes, or null once it passes `limit` bytes: the rest of the stream is cancelled unread. */
export async function readBoundedBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length") ?? "0") > limit) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** Reads a JSON body of at most `limit` bytes; a bad or oversized body is thrown as the 4xx Response. */
export async function readJsonBody(request: Request, limit: number): Promise<unknown> {
  const body = await readBoundedBody(request, limit);
  if (!body) throw json({ error: "request body is too large" }, 413);
  const raw = new TextDecoder().decode(body);
  try {
    return JSON.parse(raw);
  } catch {
    throw json({ error: "invalid JSON body" }, 400);
  }
}

const upstreamErrorSchema = z.object({
  message: z.string().optional(),
  error: z.union([
    z.string(),
    z.object({ message: z.string().optional(), error: z.string().optional() }),
  ]).optional(),
});

/** What Composio said, in full; `upstreamError` is the length a caller is shown. */
export async function upstreamMessage(response: Response, fallback: string) {
  const text = await response.text().catch(() => "");
  try {
    const body = upstreamErrorSchema.parse(JSON.parse(text));
    const nested = body.error instanceof Object ? body.error.message ?? body.error.error : body.error;
    return String(body.message ?? nested ?? fallback);
  } catch {
    return text.trim() || fallback;
  }
}

export async function upstreamError(response: Response, fallback: string) {
  return (await upstreamMessage(response, fallback)).slice(0, 240);
}

/** Workers rejects `redirect: "error"` without the `fetch_redirect_error` compatibility flag, so every call that
 * carries our API key asks for `manual` and a 3xx answer is refused here: a redirect would replay the key to another
 * address, and following it is never wanted. */
export async function upstreamFetch(input: string, init: RequestInit): Promise<Response> {
  const response = await fetch(input, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error(`upstream redirected (${response.status})`);
  }
  return response;
}

export function composioRequest(env: Env, path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set("accept", "application/json");
  headers.set("x-api-key", env.COMPOSIO_API_KEY);
  if (init?.body) headers.set("content-type", "application/json");
  return upstreamFetch(`${env.COMPOSIO_API_BASE}${path}`, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(30_000),
  });
}

/** Waiting changes neither: Composio has project keys without access to auth configs or connected accounts
 *  (https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions),
 *  and an answer of another shape keeps it. */
export function refusedForGood(error: unknown) {
  const { status } = error as { status?: number };
  return error instanceof z.ZodError || (status !== undefined && status < 500 && status !== 408 && status !== 429);
}

const connectedAccountResponseSchema = z.object({
  id: z.string().optional(),
  user_id: z.string().nullable().optional(),
  alias: z.string().nullable().optional(),
  status: z.string().optional(),
  updated_at: z.string().optional(),
  toolkit: z.object({ slug: z.string().optional() }).optional(),
  // Read only in the shape expected: another one must never fail the listing.
  auth_config: z.object({ id: z.string(), is_disabled: z.boolean().optional().catch(undefined) }).optional().catch(undefined),
  is_disabled: z.boolean().optional().catch(undefined),
  // Security: `state` holds the account's credentials as well. Only its name in the app is ever taken from it.
  state: z.object({ authScheme: z.enum(SIGN_IN_SCHEMES), val: z.object({ displayName: z.string() }) }).optional().catch(undefined),
});
export type ConnectedAccountResponse = z.infer<typeof connectedAccountResponseSchema>;
const connectedAccountsPageSchema = z.object({
  items: z.array(connectedAccountResponseSchema),
  next_cursor: z.string().nullable().optional(),
});

export async function listConnectedAccounts(env: Env, userId: string, slugs: string[]) {
  const accounts: ConnectedAccountResponse[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_CONNECTED_ACCOUNT_PAGES; page += 1) {
    const params = new URLSearchParams({
      limit: "50",
      user_ids: userId,
      order_by: "updated_at",
      order_direction: "desc",
    });
    if (slugs.length) params.set("toolkit_slugs", slugs.join(","));
    if (cursor) params.set("cursor", cursor);
    const response = await composioRequest(env, `/connected_accounts?${params}`);
    if (!response.ok) throw Object.assign(new Error(await upstreamError(response, `Account lookup failed (${response.status})`)), { status: response.status });
    const body = connectedAccountsPageSchema.parse(await response.json());
    accounts.push(...body.items);
    const next = body.next_cursor || undefined;
    if (!next || seenCursors.has(next)) return accounts;
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error("Connected-account inventory exceeded the pagination safety limit");
}

const HMAC_KEY_CACHE_MAX = 16;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

export function hmacKey(secret: string, usage: "sign" | "verify" = "verify"): Promise<CryptoKey> {
  const cacheKey = `${usage}:${secret}`;
  const cached = hmacKeyCache.get(cacheKey);
  if (cached) {
    hmacKeyCache.delete(cacheKey);
    hmacKeyCache.set(cacheKey, cached);
    return cached;
  }
  const pending = crypto.subtle
    .importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage])
    .catch((error: unknown) => {
      if (hmacKeyCache.get(cacheKey) === pending) hmacKeyCache.delete(cacheKey);
      throw error;
    });
  hmacKeyCache.set(cacheKey, pending);
  while (hmacKeyCache.size > HMAC_KEY_CACHE_MAX) hmacKeyCache.delete(hmacKeyCache.keys().next().value!);
  return pending;
}

export function base64Url(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Security: keyed and per installation, so stored rows neither name a conversation nor match across installations. */
export async function followHash(secret: string, installationId: string, conversationId: string) {
  return base64Url(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), utf8(`${installationId}:${conversationId}`)));
}
