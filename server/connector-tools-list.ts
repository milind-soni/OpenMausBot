// An engine reads a connector's tools/list once, when its session starts: a list that fails then leaves the whole
// session without connected-app tools. So each backend's last good list stands in for a failed or rate-limited one.

import { isTransientFetchError, isTransientHttpStatus } from "./transient-retry.ts";

/** Return an exact reply, or an error-only diagnostic when the server could not identify the request. */
export function parseMcpResponse(text: string, id: unknown): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidate = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value) &&
    "id" in value && value.id !== null && value.id === id && !("method" in value) && ("result" in value || "error" in value);
  const diagnostic = (value: unknown): Record<string, unknown> | null => {
    if (value === null || typeof value !== "object" || Array.isArray(value) || !("id" in value) || value.id !== null || "method" in value) return null;
    const error = "error" in value ? value.error : undefined;
    if (error === null || typeof error !== "object" || Array.isArray(error) || !("message" in error) || typeof error.message !== "string") return null;
    // This is deliberately not a correlated response: it has no id or result to consume or cache.
    return { error };
  };
  if (trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    return candidate(parsed) ? parsed : diagnostic(parsed);
  }
  const frames = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== "[DONE]")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return [];
      }
    });
  return frames.filter(candidate).at(-1) ?? frames.map(diagnostic).filter((frame) => frame !== null).at(-1) ?? null;
}

const MAX_TOOL_LIST_BACKENDS = 128;
const MAX_TOOL_LIST_PAGES = 16;
const lastToolsLists = new Map<string, Map<string | undefined, unknown>>();
function rememberToolsList(backend: string, pages: Map<string | undefined, unknown>): void {
  lastToolsLists.delete(backend);
  if (lastToolsLists.size >= MAX_TOOL_LIST_BACKENDS) lastToolsLists.delete(lastToolsLists.keys().next().value!);
  lastToolsLists.set(backend, pages);
}

function toolsListId(payload: unknown): { id: unknown; cursor: string | undefined } | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const frame = payload as { method?: unknown; id?: unknown; params?: unknown };
  if (frame.method !== "tools/list" || frame.id === undefined) return null;
  if (frame.params !== undefined && (!frame.params || typeof frame.params !== "object" || Array.isArray(frame.params))) return null;
  const cursor = (frame.params as { cursor?: unknown } | undefined)?.cursor;
  if (cursor !== undefined && typeof cursor !== "string") return null;
  return { id: frame.id, cursor };
}

function toolsResult(text: string, id: unknown): unknown {
  try {
    const frame = parseMcpResponse(text, id);
    if (!frame || !("id" in frame) || frame.id !== id || "error" in frame) return undefined;
    const result = frame.result;
    return Array.isArray((result as { tools?: unknown } | undefined)?.tools) ? result : undefined;
  } catch {
    return undefined;
  }
}

const DEFAULT_TOOLS_LIST_ATTEMPTS = 3;
const DEFAULT_TOOLS_LIST_RETRY_MS = 50;

export interface ToolsListFallbackOptions {
  /** Total attempts, including the first. */
  attempts?: number;
  retryMs?: number;
  signal?: AbortSignal;
  /** Test seam: wait between attempts. */
  sleep?: (ms: number) => Promise<void>;
}

function rememberToolsResult(
  backend: string,
  request: { cursor: string | undefined },
  result: unknown,
  pagesAtStart: Map<string | undefined, unknown> | undefined,
): void {
  if (request.cursor === undefined) {
    rememberToolsList(backend, new Map([[undefined, result]]));
    return;
  }
  const pages = lastToolsLists.get(backend);
  if (pages === pagesAtStart || (pagesAtStart === undefined && !pages?.has(undefined))) {
    const current = pages ?? new Map<string | undefined, unknown>();
    // Past the cap a later page goes unkept: a walk starts at the first page, so the head is what a fallback serves.
    if (current.has(request.cursor) || current.size < MAX_TOOL_LIST_PAGES) current.set(request.cursor, result);
    rememberToolsList(backend, current);
  }
}

/** `backend` names the endpoint and credential, so one backend's list is never served for another. */
export async function withToolsListFallback(
  backend: string,
  payload: unknown,
  send: () => Promise<Response>,
  options: ToolsListFallbackOptions = {},
): Promise<Response> {
  const request = toolsListId(payload);
  if (!request) return send();
  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULT_TOOLS_LIST_ATTEMPTS));
  const retryMs = Math.max(0, options.retryMs ?? DEFAULT_TOOLS_LIST_RETRY_MS);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pagesAtStart = lastToolsLists.get(backend);
  const cached = pagesAtStart?.get(request.cursor);
  const fallback = () => Response.json({ jsonrpc: "2.0", id: request.id, result: cached });
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const canRetry = () => attempt < attempts && !options.signal?.aborted;
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      if (isTransientFetchError(error) && canRetry()) {
        if (retryMs > 0) await sleep(retryMs);
        continue;
      }
      if (cached !== undefined) return fallback();
      throw error;
    }
    if (response.ok) {
      const result = toolsResult(await response.clone().text().catch(() => ""), request.id);
      if (result !== undefined) rememberToolsResult(backend, request, result, pagesAtStart);
      return response;
    }
    if (!isTransientHttpStatus(response.status)) return response;
    if (canRetry()) {
      await response.body?.cancel().catch(() => {});
      if (retryMs > 0) await sleep(retryMs);
      continue;
    }
    if (cached !== undefined) {
      await response.body?.cancel().catch(() => {});
      return fallback();
    }
    return response;
  }
  if (cached !== undefined) {
    return fallback();
  }
  throw new Error("tools/list did not answer");
}
