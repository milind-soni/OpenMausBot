// The agents tools' only way to the harness: loopback /api/internal/* with this turn's capability token;
// the harness authenticates and scopes every call.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

export type Json = Record<string, unknown>;
export const LOCAL_TURN_ACTION_PATH = "/api/internal/local-turn-action";
export const LOCAL_TURN_ACTION_FLAG = "OMB_LOCAL_TURN_ACTION";
export const LOCAL_TURN_ACTION_TOKEN = "OMB_LOCAL_TURN_ACTION_TOKEN";
type LocalActionReply =
  | { outcome: "completed"; result: object }
  | { outcome: "refused"; error: string }
  | { outcome: "unknown" };

export type HarnessRequest = { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal; maxResponseBytes?: number };

export interface HarnessClient {
  /** The route's JSON body; a refusal throws an Error carrying the route's `error` sentence. */
  api(path: string, init?: HarnessRequest): Promise<Json>;
  /** Like api, but a refusal comes back as its body. */
  apiResponse(path: string, init?: HarnessRequest): Promise<{ ok: boolean; status: number; body: Json }>;
}

/** Node's fetch (undici 7.29 in Electron 43) fails a call after 300 s without response headers, whatever its signal
 * allows; node:http waits as long as the harness works, such as a lent computer's command of up to 900 s. */
function send(url: URL, init: HarnessRequest): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { method: init.method ?? "GET", headers: init.headers, signal: init.signal }, (response) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (init.maxResponseBytes !== undefined && bytes > init.maxResponseBytes) {
          request.destroy(new Error("harness response exceeds its byte limit"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(init.body);
  });
}

export function createHarnessClient(baseUrl: string, token: string): HarnessClient {
  async function api(path: string, init?: HarnessRequest): Promise<Json> {
    const { ok, status, body } = await apiResponse(path, init);
    if (!ok) throw new Error(String(body.error ?? `HTTP ${status}`));
    return body;
  }

  async function apiResponse(path: string, init: HarnessRequest = {}): Promise<{ ok: boolean; status: number; body: Json }> {
    const { status, text } = await send(new URL(baseUrl + path), {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...init.headers },
    });
    const ok = status >= 200 && status < 300;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch {}
    const body = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Json : undefined;
    if (!body && ok) throw new Error(`Harness returned an invalid JSON object (HTTP ${status}).`);
    return { ok, status, body: body ?? {} };
  }

  return { api, apiResponse };
}

/** The client a spawned proxy was given:
 *   OMB_HARNESS_URL  base URL of the harness (http://127.0.0.1:8799)
 *   OMB_COMMS_TOKEN  the capability token for the internal endpoints */
export function harnessClientFromEnv(env: NodeJS.ProcessEnv): HarnessClient {
  return createHarnessClient(env.OMB_HARNESS_URL ?? "http://127.0.0.1:8799", env.OMB_COMMS_TOKEN ?? "");
}

export function localActionClientFromEnv(env: NodeJS.ProcessEnv): ((payload: Json) => Promise<LocalActionReply>) | null {
  const token = env[LOCAL_TURN_ACTION_TOKEN];
  if (env[LOCAL_TURN_ACTION_FLAG] !== "1" || !token || !env.OMB_HARNESS_URL) return null;
  let url: URL;
  try { url = new URL(env.OMB_HARNESS_URL); } catch { return null; }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  const client = createHarnessClient(url.origin, token);
  return async (payload) => {
    try {
      const { ok, status, body } = await client.apiResponse(LOCAL_TURN_ACTION_PATH, {
        method: "POST",
        body: JSON.stringify({ payload }),
        signal: AbortSignal.timeout(70_000),
        maxResponseBytes: 2048,
      });
      if (ok && body.outcome === "completed" && Object.keys(body).length === 2 &&
          typeof body.result === "object" && body.result !== null && !Array.isArray(body.result)) {
        return { outcome: "completed", result: body.result };
      }
      if ([400, 401, 403, 404, 405, 409, 413].includes(status) && typeof body.error === "string") {
        return { outcome: "refused", error: body.error };
      }
    } catch {
      return { outcome: "unknown" };
    }
    return { outcome: "unknown" };
  };
}
