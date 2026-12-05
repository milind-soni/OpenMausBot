import { allowedServerOrigin, EXAMPLE_ADDRESS } from "../electron/server-address.mjs";
import { defaultDataDir } from "../server/data-dir.ts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { listenChallengeDigest, readListenUrlRecord } from "../server/listen-url.ts";

/** A server's base URL: https anywhere, http only on loopback or a private network (LAN, Tailscale). */
export function validateBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid OpenMausBot URL: '${url}'. Start it with http:// or https://, like ${EXAMPLE_ADDRESS}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("OpenMausBot URL must use http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("OpenMausBot URL must not contain credentials; use OPENMAUSBOT_TOKEN instead");
  }
  if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash) {
    throw new Error("OpenMausBot URL must be an origin without a path, query, or fragment");
  }
  if (!allowedServerOrigin(parsed.origin)) {
    throw new Error(`${parsed.origin} is on the open internet and plain http isn't encrypted. Use the server's https:// address, or put HTTPS in front (cloudflared, Caddy or Tailscale).`);
  }
  return parsed.origin;
}

const configuredUrl = process.env.OPENMAUSBOT_URL ||
  (process.env.OMB_PORT ? `http://127.0.0.1:${process.env.OMB_PORT}` : undefined);

export const OMB_BASE_URL = validateBaseUrl(configuredUrl || "http://127.0.0.1:8799");
const DISCOVERY_URLS = configuredUrl
  ? [OMB_BASE_URL]
  : [8799, 18799, 28799].map((port) => `http://127.0.0.1:${port}`);
let discoveredBaseUrl: string | undefined;
/** True when `discoveredBaseUrl` came from listen-url.json (token-only path). */
let discoveredFromListenFile = false;

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export function requestTimeoutMs(): number {
  const raw = Number(process.env.OPENMAUSBOT_MCP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 1_000 && raw <= 120_000 ? Math.floor(raw) : DEFAULT_REQUEST_TIMEOUT_MS;
}

export function requestHeaders(options: RequestInit): NonNullable<RequestInit["headers"]> {
  const token = process.env.OPENMAUSBOT_TOKEN?.trim();
  const headers = new Headers(options.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

/** A refusal from the API, with its HTTP status for callers that branch on it. */
export class OpenMausBotApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function fetchJson(url: string, options: RequestInit = {}): Promise<any> {
  const timeout = AbortSignal.timeout(requestTimeoutMs());
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const headers = requestHeaders(options);
  const response = await fetch(url, { ...options, signal, headers });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (response.status === 403 && !new Headers(headers).has("Authorization")) {
      throw new OpenMausBotApiError(403, /on this shared server/.test(text)
        ? "This is a shared server, so a program on it without a paired session token may only check its health. Set OPENMAUSBOT_TOKEN to a paired session (openmausbot connect), as described in docs/mcp-server.md."
        : "OpenMausBot refused this request because the installed desktop app requires a paired session token. Set OPENMAUSBOT_TOKEN as described in docs/mcp-server.md.");
    }
    throw new OpenMausBotApiError(response.status, `OpenMausBot API error (${response.status}): ${text || response.statusText}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`OpenMausBot API returned a non-JSON response from ${url}`);
  }
}

/** Health probe with no Authorization header — used before a bearer is ever attached. */
async function confirmOpenMausBot(origin: string, proof: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const nonce = randomBytes(16).toString("hex");
    const timeout = AbortSignal.timeout(Math.min(requestTimeoutMs(), 2_000));
    const response = await fetch(`${origin}/api/health`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Accept: "application/json", "x-omb-listen-nonce": nonce },
    });
    if (!response.ok) return false;
    const health = await response.json() as { app?: unknown; listen?: unknown };
    if (health?.app !== "openmausbot" || typeof health.listen !== "string") return false;
    const expected = listenChallengeDigest(proof, nonce);
    try {
      return timingSafeEqual(Buffer.from(health.listen, "utf8"), Buffer.from(expected, "utf8"));
    } catch {
      return false;
    }
  } catch (error) {
    // Caller cancellation must stay AbortError so processMcpMessage returns -32800, not TOKEN_LISTEN_FOREIGN.
    if (signal?.aborted) throw error;
    return false;
  }
}

export async function probeBaseUrls(candidates: string[]): Promise<string> {
  const failures: string[] = [];
  for (const unvalidated of candidates) {
    const candidate = validateBaseUrl(unvalidated);
    try {
      const health = await fetchJson(`${candidate}/api/health`, {
        signal: AbortSignal.timeout(Math.min(requestTimeoutMs(), 2_000)),
      });
      if (health?.app !== "openmausbot") {
        failures.push(`${candidate} answered, but it was not OpenMausBot`);
        continue;
      }
      return candidate;
    } catch (error) {
      failures.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Could not find a running OpenMausBot server. ${failures.join("; ")}`);
}

const TOKEN_LISTEN_MISSING = "Set OPENMAUSBOT_URL or OMB_PORT when using OPENMAUSBOT_TOKEN so credentials are never sent during port discovery (or keep the app running so it can write listen-url.json in the data folder)";
const TOKEN_LISTEN_FOREIGN = "listen-url.json points at a port that is not OpenMausBot; set OPENMAUSBOT_URL or OMB_PORT, or restart the app";

export async function resolveBaseUrl(dataDir: string = defaultDataDir(), options: { signal?: AbortSignal } = {}): Promise<string> {
  const tokenOnly = Boolean(process.env.OPENMAUSBOT_TOKEN?.trim() && !configuredUrl);
  if (tokenOnly) {
    // Re-read every time: a restart can move the port, and a stale cache must not keep sending the bearer there.
    const recorded = readListenUrlRecord(dataDir);
    if (!recorded) {
      discoveredBaseUrl = undefined;
      discoveredFromListenFile = false;
      throw new Error(TOKEN_LISTEN_MISSING);
    }
    const origin = validateBaseUrl(recorded.url);
    // Prove the endpoint holds the listen-url proof before requestHeaders can attach the bearer.
    if (!(await confirmOpenMausBot(origin, recorded.proof, options.signal))) {
      discoveredBaseUrl = undefined;
      discoveredFromListenFile = false;
      throw new Error(TOKEN_LISTEN_FOREIGN);
    }
    discoveredBaseUrl = origin;
    discoveredFromListenFile = true;
    return origin;
  }
  if (discoveredBaseUrl && !discoveredFromListenFile) return discoveredBaseUrl;
  discoveredBaseUrl = await probeBaseUrls(DISCOVERY_URLS);
  discoveredFromListenFile = false;
  return discoveredBaseUrl;
}

/** Origin already discovered, or the configured default when nothing has answered yet. */
export function reportedBaseUrl(): string {
  return discoveredBaseUrl ?? OMB_BASE_URL;
}

export async function request(path: string, options: RequestInit = {}, baseUrl?: string) {
  const target = baseUrl ? validateBaseUrl(baseUrl) : await resolveBaseUrl(defaultDataDir(), { signal: options.signal ?? undefined });
  return fetchJson(`${target}${path}`, options);
}
