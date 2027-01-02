// Portable AI API keys and custom providers kept in step between this computer and the person's own My Cloud.
// Local-only model endpoints (localhost/LAN, Ollama, LM Studio), OAuth subscriptions, Bedrock AWS profiles, and
// Cloud-included services (voice, Boat, X research, decider) are left out so each place keeps its own.
import { createHash } from "node:crypto";

import { canonicalJson } from "../shared/package-format.ts";
import { isClaudeEndpoint } from "./claude-endpoints.ts";
import { addressHere, KEY_PROVIDERS, modelStaysHere } from "./cloud-connections.ts";
import { isCodexEndpoint } from "./codex-endpoints.ts";
import type { AppConfig } from "./config.ts";
import { decodeCustomHeaders, type OpenAICompatCustomHeadersConfig } from "./drivers/openai-compat-headers.ts";
import { OLLAMA_PLACEHOLDER_KEY } from "./drivers/ollama.ts";
import { endpointBaseUrl, isAddedEndpoint } from "./openai-compat-endpoints.ts";

export type CustomProviderKind = "openai-compat" | "claude-endpoint" | "codex-endpoint";

export type PortableCustomProvider =
  | {
    kind: "openai-compat";
    displayName: string;
    url: string;
    key: string;
    models?: string[];
    customHeaders?: OpenAICompatCustomHeadersConfig;
  }
  | {
    kind: "claude-endpoint";
    displayName: string;
    baseUrl: string;
    token: string;
    model?: string;
    opusModel?: string;
    sonnetModel?: string;
    haikuModel?: string;
    smallFastModel?: string;
    cacheKeepWarm?: boolean;
  }
  | {
    kind: "codex-endpoint";
    displayName: string;
    baseUrl: string;
    token: string;
    model?: string;
  };

export interface PortableProviderKeysSnapshot {
  /** Built-in API-key provider fragments keyed by `key:<providerId>`, ready for PATCH /api/config. */
  providers: Record<string, Partial<AppConfig>>;
  /** Portable custom providers keyed by `custom:<kind>:<hash16>`, ready for POST/PATCH /api/instances/*. */
  customs: Record<string, PortableCustomProvider>;
  /** Non-secret SHA-256 hex digest of each entry in `providers` and `customs`. */
  digests: Record<string, string>;
}

const EXTRA_KEY_PROVIDERS: ReadonlyArray<{ id: string; config(cfg: AppConfig): Partial<AppConfig> | null }> = [
  { id: "deepseek", config: (cfg) => (cfg.deepseek?.key ? { deepseek: { key: cfg.deepseek.key } } : null) },
  { id: "minimax", config: (cfg) => (cfg.minimax?.key ? { minimax: { key: cfg.minimax.key } } : null) },
];

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const digestOf = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

/** Deterministic sync key for one custom provider across places; matches `customSyncKey` in electron/provider-keys-sync.mjs. */
export function customSyncKey(kind: CustomProviderKind, url: string, displayName: string): string {
  const normalizedUrl = (endpointBaseUrl(url) ?? url.trim()).toLowerCase();
  const normalizedName = displayName.trim().toLowerCase();
  const hash = createHash("sha256").update(`${kind}\0${normalizedUrl}\0${normalizedName}`).digest("hex").slice(0, 16);
  return `custom:${kind}:${hash}`;
}

function portableCustomHeaders(raw: unknown): OpenAICompatCustomHeadersConfig | undefined {
  if (raw === undefined) return undefined;
  try { return decodeCustomHeaders(raw); } catch { return undefined; }
}

function collectOpenAiCompatFragment(cfg: AppConfig): Partial<AppConfig> | null {
  const entry = cfg.openaiCompat;
  if (!entry?.key) return null;
  const out: Record<string, unknown> = {};
  for (const field of ["key", "url", "model", "provider"] as const) {
    if (typeof entry[field] === "string" && entry[field]) out[field] = entry[field];
  }
  const headers = portableCustomHeaders(entry.customHeaders);
  if (headers) out.customHeaders = headers;
  const fragment: Partial<AppConfig> = { openaiCompat: out as AppConfig["openaiCompat"] };
  return modelStaysHere(fragment) ? null : fragment;
}

/** Collects every portable API-key provider and non-local custom provider from `cfg`, plus their non-secret digests. */
export function collectPortableProviderKeys(cfg: AppConfig): PortableProviderKeysSnapshot {
  const providers: Record<string, Partial<AppConfig>> = {};
  const customs: Record<string, PortableCustomProvider> = {};
  const digests: Record<string, string> = {};

  for (const provider of [...KEY_PROVIDERS, ...EXTRA_KEY_PROVIDERS]) {
    const fragment = provider.id === "openaiCompat" ? collectOpenAiCompatFragment(cfg) : provider.config(cfg);
    if (!fragment || modelStaysHere(fragment)) continue;
    const key = `key:${provider.id}`;
    providers[key] = fragment;
    digests[key] = digestOf(fragment);
  }

  for (const [instanceId, entry] of Object.entries(cfg.instances ?? {})) {
    if (!entry || entry.hidden === true) continue;
    if (isAddedEndpoint(instanceId, entry)) {
      const config = record(entry.config) ? entry.config : {};
      if (config.local === true || config.catalog !== undefined) continue;
      const url = typeof config.url === "string" ? endpointBaseUrl(config.url) : null;
      const apiKey = text(config.key);
      const displayName = text(entry.displayName);
      if (!url || !apiKey || apiKey === OLLAMA_PLACEHOLDER_KEY || !displayName || addressHere(url)) continue;
      const models = Array.isArray(config.managedModels)
        ? [...new Set(config.managedModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim()))]
        : undefined;
      const customHeaders = portableCustomHeaders(config.customHeaders);
      const payload: PortableCustomProvider = {
        kind: "openai-compat",
        displayName,
        url,
        key: apiKey,
        ...(models?.length ? { models } : {}),
        ...(customHeaders ? { customHeaders } : {}),
      };
      const key = customSyncKey("openai-compat", url, displayName);
      customs[key] = payload;
      digests[key] = digestOf(payload);
      continue;
    }

    if (isClaudeEndpoint(entry)) {
      const env = entry.environment ?? {};
      const config = record(entry.config) ? entry.config : {};
      const baseUrl = typeof env.ANTHROPIC_BASE_URL === "string" ? endpointBaseUrl(env.ANTHROPIC_BASE_URL) : null;
      const token = text(env.ANTHROPIC_AUTH_TOKEN) || text(env.ANTHROPIC_API_KEY);
      const displayName = text(entry.displayName);
      if (!baseUrl || !token || !displayName || addressHere(baseUrl)) continue;
      const model = text(env.ANTHROPIC_MODEL);
      const opusModel = text(env.ANTHROPIC_DEFAULT_OPUS_MODEL);
      const sonnetModel = text(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
      const haikuModel = text(env.ANTHROPIC_DEFAULT_HAIKU_MODEL);
      const smallFastModel = text(env.ANTHROPIC_SMALL_FAST_MODEL);
      const payload: PortableCustomProvider = {
        kind: "claude-endpoint",
        displayName,
        baseUrl,
        token,
        ...(model ? { model } : {}),
        ...(opusModel ? { opusModel } : {}),
        ...(sonnetModel ? { sonnetModel } : {}),
        ...(haikuModel ? { haikuModel } : {}),
        ...(smallFastModel ? { smallFastModel } : {}),
        ...(config.cacheKeepWarm === true ? { cacheKeepWarm: true } : {}),
      };
      const key = customSyncKey("claude-endpoint", baseUrl, displayName);
      customs[key] = payload;
      digests[key] = digestOf(payload);
      continue;
    }

    if (isCodexEndpoint(entry)) {
      const env = entry.environment ?? {};
      const config = record(entry.config) ? entry.config : {};
      const endpoint = record(config.endpoint) ? config.endpoint : {};
      const baseUrl = typeof endpoint.url === "string" ? endpointBaseUrl(endpoint.url) : null;
      const token = text(env.OPENMAUSBOT_CODEX_API_KEY);
      const displayName = text(entry.displayName);
      if (!baseUrl || !token || !displayName || addressHere(baseUrl)) continue;
      const model = text(endpoint.model);
      const payload: PortableCustomProvider = {
        kind: "codex-endpoint",
        displayName,
        baseUrl,
        token,
        ...(model ? { model } : {}),
      };
      const key = customSyncKey("codex-endpoint", baseUrl, displayName);
      customs[key] = payload;
      digests[key] = digestOf(payload);
    }
  }

  return { providers, customs, digests };
}
