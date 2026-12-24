import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { InstanceConfig, InstanceConfigMap } from "./contracts.ts";
import { customHeadersPatchSchema, decodeCustomHeaders, stripSensitiveCustomHeaders, summarizeCustomHeaders } from "./drivers/openai-compat-headers.ts";
import { isOllamaServer, OLLAMA_PLACEHOLDER_KEY, probeOllama } from "./drivers/ollama.ts";

export { summarizeCustomHeaders };

export const ADDED_ENDPOINT_PREFIX = "openai-compat-";

/** Origin and path only. The driver appends /models and /chat/completions, and fetch refuses URLs with credentials. */
export function endpointBaseUrl(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** What the instance list shows: never userinfo, query or fragment, even from a hand-edited config.json. */
export function endpointDisplayUrl(config: unknown): string | undefined {
  const raw = (config as { url?: unknown } | undefined)?.url;
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? `${url.origin}${url.pathname}`.replace(/\/+$/, "") : undefined;
  } catch {
    return undefined;
  }
}

export const addEndpointSchema = z.object({
  displayName: z.string().trim().min(1).max(80),
  url: z.string().max(512),
  key: z.string().trim().min(1).max(4096),
  models: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  catalog: z.enum(["lmstudio", "ollama"]).optional(),
  local: z.boolean().optional(),
  customHeaders: customHeadersPatchSchema.optional(),
}).strict();

export type AddEndpoint = z.infer<typeof addEndpointSchema>;

export function isAddedEndpoint(instanceId: string, entry: InstanceConfig | undefined): boolean {
  return entry?.driver === "openai-compat" && instanceId.startsWith(ADDED_ENDPOINT_PREFIX);
}

/** Ollama and LM Studio are added once per address: a second entry only shows the same engine twice. Returns why, or null. */
export function localServerAlreadyAdded(instances: InstanceConfigMap, rawUrl: string): string | null {
  const url = endpointBaseUrl(rawUrl);
  const existing = url ? Object.entries(instances).find(([instanceId, entry]) => isAddedEndpoint(instanceId, entry) && endpointDisplayUrl(entry.config) === url) : undefined;
  return existing ? `"${existing[1].displayName ?? existing[0]}" at ${url} is already an engine (${existing[0]}). Use that one; do not add it again.` : null;
}

export function addEndpoint(instances: InstanceConfigMap, body: AddEndpoint): { instanceId: string } | { error: string } {
  const url = endpointBaseUrl(body.url);
  if (!url) return { error: "Enter an http or https base URL without a user name, password or query string." };
  if (/^https?:\/\//i.test(body.key)) return { error: "That API key looks like a URL. Paste the secret key itself, not a web address." };
  const instanceId = `${ADDED_ENDPOINT_PREFIX}${randomUUID()}`;
  const models = [...new Set(body.models ?? [])];
  const customHeaders = body.customHeaders !== undefined ? decodeCustomHeaders(body.customHeaders) : undefined;
  instances[instanceId] = {
    driver: "openai-compat", displayName: body.displayName, access: "api",
    config: { key: body.key, url, ...(models.length ? { managedModels: models } : {}), ...(body.catalog ? { catalog: body.catalog } : {}), ...(body.local === true ? { local: true } : {}), ...(customHeaders ? { customHeaders } : {}) },
  };
  return { instanceId };
}

/** A new base URL and, optionally, a new key for an added server, in place: its id, models and bots stay. A saved key is
 * only sent on to the origin (scheme, host and port) it was entered for, so a move to another origin, or from https to
 * http, needs the key again. Ollama's placeholder key is no secret and moves with it. */
export function changeEndpointAddress(
  instances: InstanceConfigMap, instanceId: string, change: { url?: string; apiKey?: string },
): { addressChanged: boolean } | { error: string; status: 400 | 409 } {
  const entry = instances[instanceId];
  const config = (entry.config ?? {}) as Record<string, unknown>;
  const saved = typeof config.url === "string" ? endpointBaseUrl(config.url) : null;
  const url = change.url === undefined ? saved : endpointBaseUrl(change.url);
  if (!url) return { status: 400, error: "Enter an http or https base URL without a user name, password or query string." };
  if (change.apiKey !== undefined && /^https?:\/\//i.test(change.apiKey)) {
    return { status: 400, error: "That API key looks like a URL. Paste the secret key itself, not a web address." };
  }
  const originChanged = !saved || new URL(url).origin !== new URL(saved).origin;
  if (change.apiKey === undefined && config.key !== OLLAMA_PLACEHOLDER_KEY && originChanged) {
    return { status: 400, error: "Enter the API key again: a saved key is only sent to the server it was entered for." };
  }
  if (config.catalog && url !== saved) {
    const others = Object.fromEntries(Object.entries(instances).filter(([id]) => id !== instanceId));
    const duplicate = localServerAlreadyAdded(others, url);
    if (duplicate) return { status: 409, error: duplicate };
  }
  const { customHeaders: priorHeaders, ...restConfig } = config;
  const nextHeaders = originChanged && priorHeaders !== undefined ? stripSensitiveCustomHeaders(priorHeaders) : priorHeaders;
  entry.config = { ...restConfig, url, ...(change.apiKey !== undefined ? { key: change.apiKey } : {}), ...(nextHeaders !== undefined ? { customHeaders: nextHeaders } : {}) };
  return { addressChanged: url !== saved };
}

export const MAX_MODELS_BODY_BYTES = 8 * 1024 * 1024;

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) return undefined;
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}

/** Whether the server at `url` lists its models with `key`: Ollama's own list for an Ollama server, else /models. */
export async function endpointModelsReadable(
  config: { url: string; key: string; catalog?: unknown },
  timeoutMs = 8_000,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (isOllamaServer(config)) return ["ready", "no-models"].includes((await probeOllama(config.url, { key: config.key, timeoutMs })).state);
  try {
    const response = await fetchImpl(`${config.url}/models`, {
      headers: { authorization: `Bearer ${config.key}` }, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const body = await readBoundedJson(response, MAX_MODELS_BODY_BYTES);
    return Array.isArray(body) || (body !== null && typeof body === "object" && Array.isArray((body as { data?: unknown }).data));
  } catch {
    return false;
  }
}

export function openAiCompatSummaryFields(entry: InstanceConfig | undefined): Record<string, unknown> {
  if (!entry || entry.driver !== "openai-compat") return {};
  const config = entry.config as { replyWaitMinutes?: unknown; customHeaders?: unknown } | undefined;
  const replyWaitMinutes = typeof config?.replyWaitMinutes === "number" ? config.replyWaitMinutes : undefined;
  const customHeaders = config?.customHeaders !== undefined ? summarizeCustomHeaders(config.customHeaders) : undefined;
  return {
    ...(replyWaitMinutes !== undefined ? { replyWaitMinutes } : {}),
    ...(customHeaders ? { customHeaders } : {}),
  };
}

export function withEndpointUrls(described: unknown, configs: InstanceConfigMap): unknown {
  if (!Array.isArray(described)) return described;
  return described.map((instance: { instanceId?: string }) => {
    const entry = instance.instanceId ? configs[instance.instanceId] : undefined;
    if (!entry) return instance;
    const compat = openAiCompatSummaryFields(entry);
    if (!isAddedEndpoint(instance.instanceId!, entry)) {
      return Object.keys(compat).length ? { ...instance, ...compat } : instance;
    }
    const url = endpointDisplayUrl(entry.config);
    const managedModels = (entry.config as { managedModels?: unknown } | undefined)?.managedModels;
    const placeholderKey = (entry.config as { key?: unknown } | undefined)?.key === OLLAMA_PLACEHOLDER_KEY;
    return { ...instance, ...compat, ...(url ? { url } : {}), ...(Array.isArray(managedModels) ? { managedModels } : {}), ...(placeholderKey ? { placeholderKey } : {}) };
  });
}
