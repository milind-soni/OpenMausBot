import { isIP } from "node:net";

// Transcript-replay driver for OpenRouter, Groq, Together, llama.cpp, and
// other endpoints that speak the OpenAI chat-completions contract.
import { titleCaseModelId, type ModelCatalog, type ProviderDriver } from "../contracts.ts";
import { onWorkspaceServer, operatorEnvKey } from "../credential-env.ts";
import { isLoopback } from "../provider-key-check.ts";
import { isGlmOrigin } from "../../shared/glm-provider.ts";
import { lmStudioV1Catalog } from "./local-inject.ts";
import { openAIReplacement } from "./model-not-found.ts";
import { isContextName, isOllama, pickedName, serveWithWindow } from "./ollama-context.ts";
import { isOllamaServer, OLLAMA_PLACEHOLDER_KEY, ollamaOrigin, ollamaUnavailable, onOllamaPort, probeOllama, thinkingEffort, type OllamaModel, type OllamaStatus } from "./ollama.ts";
import { createOpenAIChatRuntime } from "./openai-chat.ts";
import { readBoundedJson, JSON_BODY_LIMIT_BYTES } from "./openai-chat-fetch.ts";
import { decodeCustomHeaders, type OpenAICompatCustomHeadersConfig } from "./openai-compat-headers.ts";
import { decodeReasoningEfforts, reasoningBody, reasoningCatalog, reasoningChoices, rememberReasoning, waitForCatalog, type ReasoningChoices } from "./compat-reasoning.ts";
import {
  freeDefault, freeFallbackCatalog, freeLabel, freeToolModels, freeToolsFirst, isOpenRouterOrigin, openRouterFreeTier,
  textOnlyModels, withOpenRouterTurns, type OpenRouterModelRow,
} from "./openrouter-free.ts";

const DRIVER_KIND = "openai-compat";
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
const idleTimeoutMs = () => {
  const raw = process.env.OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS;
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1_000 && value <= 2_147_483_647 ? value : DEFAULT_IDLE_TIMEOUT_MS;
};
const LIVENESS_EVERY_MS = 30_000;
const livenessEveryMs = () => {
  const value = Number(process.env.OPENMAUS_OPENAI_COMPAT_PROBE_MS);
  return Number.isSafeInteger(value) && value >= 100 ? value : LIVENESS_EVERY_MS;
};
/** Ollama, LM Studio or llama.cpp on this machine or a home or office network: asking it for its models is free. */
function unwrapMappedIpv4(host: string): string {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (!hex) return host;
  const hi = Number.parseInt(hex[1]!, 16), lo = Number.parseInt(hex[2]!, 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

export function onThisNetwork(url: string): boolean {
  let host: string;
  try { host = unwrapMappedIpv4(new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()); } catch { return false; }
  if (isLoopback(host) || host.endsWith(".local")) return true;
  // A name is not an address: `10.example.com` is someone else's server, and only a literal in these ranges is ours.
  if (isIP(host) === 0) return false;
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host);
}
const DEFAULT_MODELS: ModelCatalog = {
  default: "meta-llama/llama-3.3-70b-instruct",
  options: [
    { id: "meta-llama/llama-3.3-70b-instruct", label: "Llama 3.3 70B (OpenRouter)", custom: true },
    { id: "llama-3.3-70b-versatile", label: "Llama 3.3 70B (Groq)", custom: true },
  ],
};

const NO_MODELS: ModelCatalog = { default: "", options: [] };
const OLLAMA_STATUS_MS = 5_000;
const OLLAMA_FIRST_LIST_MS = 2_000;

/** Qwen3.6's chat template drops earlier turns' thinking unless asked to keep it, which changes the prompt's start at every
 * new message; a hybrid model then reads it all again. llama.cpp, vLLM and SGLang pass these to the template, and a
 * template without the option ignores it. https://huggingface.co/Qwen/Qwen3.6-35B-A3B#preserve-thinking */
const KEEP_EARLIER_THINKING = { preserve_thinking: true };

const withEffort = (effort: string | undefined) => effort ? { reasoning_effort: effort } : {};
const EFFORT_CHOICES = ["low", "medium", "high"].map((id) => ({ id, label: titleCaseModelId(id, /[-_ ]+/) }));
/** OpenAI's reasoning models, gpt-5 onward. o1-mini, o1-preview and the chat aliases refuse `reasoning_effort`. */
const OPENAI_REASONING = /^(?:o1(?!-mini|-preview)|o[3-9]|gpt-(?:[5-9]|[1-9]\d)(?![\d.]*-chat))/i;

const localFacts = ({ bytes, parameters, quantization, tools, vision }: OllamaModel) => ({
  ...(bytes ? { bytes } : {}), ...(parameters ? { parameters } : {}), ...(quantization ? { quantization } : {}),
  ...(tools !== undefined ? { tools } : {}), ...(vision !== undefined ? { vision } : {}),
});

const DEFAULT_KEY_ENV = "OPENAI_COMPAT_API_KEY";
/** A provider's own key: such an instance never falls back to the workspace OpenAI-compatible key, URL,
 * model or routing. */
const OWN_KEY_ENVS = new Set(["OMB_OPENAI_API_KEY", "OMB_OPENROUTER_API_KEY"]);

/** OpenAI's small models since GPT-5.6. They reason at medium unless told not to, and Chat Completions takes their tool
 * calls only at `none`: https://developers.openai.com/api/docs/models/gpt-6-luna */
const openAIQuick = (id: string) => /^gpt-[\d.]+-luna\b/i.test(id) ? { quick: { variant: "none" } } : {};

const OPENAI_MODELS: ModelCatalog = {
  default: "gpt-6.2-sol",
  options: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"].map((id) => ({ id, label: id, ...openAIQuick(id) })),
};

/** Gemini takes a clip inline in the request; a larger one keeps going as sampled frames. */
const GEMINI_VIDEO_BYTES = 12 * 1024 * 1024;

/** Google's Gemini API, added as an OpenAI-compatible server (Settings → API keys → Other). */
function isGeminiOrigin(url: string): boolean {
  try {
    return new URL(url).origin === "https://generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

/** Gemini's /models names each model "models/<id>" and also lists embedding, speech, image and live-audio models. */
function geminiChatModelId(id: string): string | null {
  const bare = id.replace(/^models\//, "");
  return bare.startsWith("gemini-") && !/embedding|tts|image|live|native-audio/.test(bare) ? bare : null;
}

/** OpenAI's /models also lists embeddings, speech, images, moderation and Responses-only models. */
export function isOpenAIChatModel(id: string): boolean {
  if (!/^(gpt-|chatgpt-|o\d)/i.test(id)) return false;
  return !/(audio|realtime|tts|transcribe|search|image|embedding|moderation|instruct|codex|computer-use|deep-research|-pro\b)/i.test(id);
}

export interface OpenAICompatConfig {
  tools?: boolean;
  url: string;
  apiKeyEnv: string;
  /** Which model list the server serves besides /models: OpenAI's own, LM Studio's native /api/v1/models, or
   * Ollama's /api/tags. */
  catalog?: "openai" | "lmstudio" | "ollama";
  key?: string;
  model?: string;
  provider?: string;
  managedModels?: string[];
  /** Optional model-specific reasoning choices for endpoints that do not advertise them. */
  reasoningEfforts?: Record<string, string[]>;
  /** How long a turn waits for the next piece of a reply before giving up; unset follows the server's default. */
  replyWaitMinutes?: number;
  /** Opt-in outbound HTTP headers with trusted runtime variables such as {threadId}. */
  customHeaders?: OpenAICompatCustomHeadersConfig;
  /** The server serves a local model from an address that is not on this machine or network: a tunnel, a VPN
   * hostname or a reverse proxy in front of Ollama, LM Studio or llama.cpp. Local-model turn handling applies. */
  local?: boolean;
  /** Requests the server serves at once: raises the local-server queue past its conservative single slot. For
   * servers that batch concurrent requests themselves (oMLX's max_concurrent_requests, vLLM, …) — without it, turns
   * to the same origin are serialized one at a time to spare llama.cpp's shared KV cache. */
  localConcurrency?: number;
}

/** Whether a turn on this server gets local-model handling: text-form tool-call recovery, the repeat guard and
 * corrective rounds. An address on this network says yes on its own; `local` opts in one that is not. */
export function servesLocalModel(config: Pick<OpenAICompatConfig, "url" | "local">): boolean {
  return config.local === true || onThisNetwork(config.url);
}

const CATALOGS = ["openai", "lmstudio", "ollama"] as const;
export const MAX_REPLY_WAIT_MINUTES = 60;
const isReplyWait = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_REPLY_WAIT_MINUTES;

function positiveTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** The window a /models row advertises: OpenRouter's context_length and top_provider.context_length, vLLM's
 * max_model_len and the like. A serving provider may cap the usable window below the model's nominal one.
 * LiteLLM reports only max_input_tokens, on the row or under model_info; its max_tokens is the output budget. */
export function advertisedContextWindow(row: Record<string, unknown>): number | undefined {
  const limits = ["context_length", "context_window", "max_model_len", "max_context_length", "contextWindow"].map((key) => positiveTokens(row[key]));
  const provider = row.top_provider;
  if (provider && typeof provider === "object") limits.push(positiveTokens((provider as Record<string, unknown>).context_length));
  const metadata = row.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const nested = metadata as Record<string, unknown>;
    limits.push(positiveTokens(nested.context_window), positiveTokens(nested.context_length));
  }
  const valid = limits.filter((value): value is number => value !== undefined);
  if (valid.length) return Math.min(...valid);
  const info = row.model_info;
  return positiveTokens(row.max_input_tokens) ?? (info && typeof info === "object" ? positiveTokens((info as Record<string, unknown>).max_input_tokens) : undefined);
}

function isOpenRouterUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

const isClaudeModel = (model: string) => /^anthropic\//iu.test(model);
/** A Claude model has no chat template, so a gateway on this network (LiteLLM, say) that passes template options on to
 * Bedrock or Anthropic gets the request refused for its unknown field. Matches `claude-…`, `anthropic/claude-…` and
 * Bedrock's `us.anthropic.claude-…`, but not an open model distilled from Claude (`Qwen3-14B-Claude-…`). */
const hasNoChatTemplate = (model: string) => /(?:^|[/.:])claude[-_.]/iu.test(model);

/** OpenRouter caches a Claude prompt only when asked; `session_id` keeps one thread on the provider that holds its cache.
 * https://openrouter.ai/docs/features/prompt-caching */
function openRouterPromptCache(threadId: string | undefined): Record<string, unknown> {
  return { cache_control: { type: "ephemeral" }, ...(threadId ? { session_id: threadId } : {}) };
}

function loopbackLmStudioV1Url(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return null;
    if (url.pathname.replace(/\/+$/, "") !== "/v1") return null;
    return `${url.origin}/api/v1/models`;
  } catch {
    return null;
  }
}

function decodeConfig(raw: unknown): OpenAICompatConfig {
  const config = (raw ?? {}) as Record<string, unknown>;
  const reasoningEfforts = decodeReasoningEfforts(config.reasoningEfforts);
  const localConcurrency = positiveTokens(config.localConcurrency);
  if (config.tools !== undefined && typeof config.tools !== "boolean") throw new Error("tools must be a boolean");
  if (config.managedModels !== undefined && (!Array.isArray(config.managedModels) || !config.managedModels.length || config.managedModels.some(model => typeof model !== "string" || !model.trim()))) throw new Error("Invalid managed models.");
  const ownKey = typeof config.apiKeyEnv === "string" && OWN_KEY_ENVS.has(config.apiKeyEnv);
  if (config.catalog !== undefined && !CATALOGS.includes(config.catalog as never)) throw new Error("catalog must be \"openai\", \"lmstudio\" or \"ollama\"");
  if (config.replyWaitMinutes !== undefined && !isReplyWait(config.replyWaitMinutes)) throw new Error(`replyWaitMinutes must be a whole number from 1 to ${MAX_REPLY_WAIT_MINUTES}`);
  if (config.local !== undefined && typeof config.local !== "boolean") throw new Error("local must be a boolean");
  const envUrl = ownKey ? undefined : process.env.OPENAI_COMPAT_URL;
  const inherits = !ownKey && onWorkspaceServer(config.url, envUrl);
  return {
    ...(config.tools !== undefined ? { tools: config.tools as boolean } : {}),
    ...(config.managedModels ? { managedModels: config.managedModels as string[] } : {}),
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
    ...(isReplyWait(config.replyWaitMinutes) ? { replyWaitMinutes: config.replyWaitMinutes } : {}),
    ...(config.local === true ? { local: true } : {}),
    ...(localConcurrency !== undefined ? { localConcurrency } : {}),
    ...(config.customHeaders !== undefined ? { customHeaders: decodeCustomHeaders(config.customHeaders) } : {}),
    url: (typeof config.url === "string" && config.url ? config.url : envUrl || "https://openrouter.ai/api/v1")
      .replace(/\/+$/, ""),
    apiKeyEnv: typeof config.apiKeyEnv === "string" && config.apiKeyEnv
      ? config.apiKeyEnv
      : DEFAULT_KEY_ENV,
    ...(CATALOGS.includes(config.catalog as never) ? { catalog: config.catalog as OpenAICompatConfig["catalog"] } : {}),
    key: typeof config.key === "string" && config.key ? config.key : undefined,
    model: typeof config.model === "string" && config.model
      ? config.model
      : inherits ? process.env.OPENAI_COMPAT_MODEL || undefined : undefined,
    // An explicit empty override disables inherited routing; absent still inherits the global pin.
    provider: typeof config.provider === "string"
      ? config.provider || undefined
      : inherits ? process.env.OPENAI_COMPAT_PROVIDER || undefined : undefined,
  };
}

/** `openmausbot setup` saves the model a connection was made on: once OpenAI shuts it down, its replacement stands in. */
function withLiveModel(config: OpenAICompatConfig): OpenAICompatConfig {
  const replacement = config.model ? openAIReplacement(config.url, config.model) : null;
  return replacement ? { ...config, model: replacement } : config;
}

export const OpenAICompatDriver: ProviderDriver<OpenAICompatConfig> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Other (OpenAI-compatible)",
    supportsMultipleInstances: true,
    access: "api",
  },
  models: DEFAULT_MODELS,
  install: {
    docsUrl: "https://openrouter.ai/keys",
    settings: "connections",
    signInCommand: "Save an OpenAI-compatible API key in Settings → AI → Providers, or set OPENAI_COMPAT_API_KEY on the server.",
  },
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input) {
    const config = withLiveModel(input.config);
    // An instance naming its own key variable reads only that one: the workspace key must not reach its host.
    const ownKeyVariable = config.apiKeyEnv !== DEFAULT_KEY_ENV;
    const savedKey =
      config.key ??
      input.environment[config.apiKeyEnv] ??
      (ownKeyVariable ? undefined : input.environment[DEFAULT_KEY_ENV]) ??
      operatorEnvKey(config.apiKeyEnv) ??
      (ownKeyVariable ? undefined : operatorEnvKey(DEFAULT_KEY_ENV)) ??
      "";
    // A server someone gave a fixed model list to is not asked what else it might be, unless it is on Ollama's own port.
    const ollamaCandidate = config.catalog === "ollama" || (config.catalog === undefined && (onOllamaPort(config.url) || (onThisNetwork(config.url) && !config.managedModels)));
    // Another server on this network is only asked for Ollama's model list once it has answered Ollama's version route.
    const answersAsOllama = () => isOllamaServer(config) || isOllama(ollamaOrigin(config.url));
    if (!savedKey && ollamaCandidate && !isOllamaServer(config) && await answersAsOllama()) await probeOllama(config.url, { timeoutMs: 1_500 });
    const apiKey = savedKey || (ollamaCandidate && isOllamaServer(config) ? OLLAMA_PLACEHOLDER_KEY : "");
    const missingKey = !ownKeyVariable || OWN_KEY_ENVS.has(config.apiKeyEnv)
      ? "No API key — open Settings → AI → Providers."
      : `no API key — set ${config.apiKeyEnv} or add it to the instance config`;
    const glm = isGlmOrigin(config.url);
    const seeded = config.catalog === "openai" ? OPENAI_MODELS : isOllamaServer(config) || glm ? NO_MODELS : DEFAULT_MODELS;
    let catalog: ModelCatalog = config.managedModels
      ? { default: config.managedModels[0], options: config.managedModels.map(id => ({ id, label: id })) }
      : config.model
      ? {
          default: config.model,
          options: seeded.options.some((model) => model.id === config.model)
            ? seeded.options
            : [{ id: config.model, label: config.model, custom: true }, ...seeded.options],
        }
      : seeded;
    const openRouter = Boolean(apiKey) && !config.managedModels && isOpenRouterOrigin(config.url);
    const gemini = isGeminiOrigin(config.url);
    const freeTier = () => openRouter ? openRouterFreeTier(apiKey, config.url) : Promise.resolve(null);

    const facts = new Map<string, OllamaModel>();
    let textOnly = new Set<string>();
    const reasoningMetadata = new Map<string, ReasoningChoices>();
    const reasoningFor = (model: string) => reasoningChoices({
      model, catalog, metadata: reasoningMetadata, configured: config.reasoningEfforts,
      manual: config.catalog !== "openai" && !isOllamaServer(config),
      wire: isOpenRouterOrigin(config.url) ? "nested" : "flat",
    });
    const fact = (model: string) => facts.get(model) ?? facts.get(`${model}:latest`);
    let ollama: { at: number; status: Promise<OllamaStatus> } | null = null;
    const checkOllama = () => {
      if (!ollama || Date.now() - ollama.at > OLLAMA_STATUS_MS) ollama = { at: Date.now(), status: probeOllama(config.url, { key: apiKey, timeoutMs: 3_000 }) };
      return ollama.status;
    };
    const listOllama = async (): Promise<boolean> => {
      if (!await answersAsOllama()) return false;
      const status = await probeOllama(config.url, { key: apiKey, timeoutMs: 8_000, capabilities: true });
      ollama = { at: Date.now(), status: Promise.resolve(status) };
      if (!isOllamaServer(config) || (status.state !== "ready" && status.state !== "no-models")) return false;
      facts.clear();
      for (const model of status.models) facts.set(model.name, model);
      if (config.managedModels) return true;
      const options: ModelCatalog["options"] = status.models.map((model) => ({
        id: model.name, label: model.name, custom: true, local: localFacts(model),
        ...(model.thinking ? { variants: model.thinking.choices.map((id) => ({ id, label: titleCaseModelId(id, /[-_ ]+/) })) } : {}),
      }));
      if (config.model && !options.some((model) => model.id === config.model)) options.unshift({ id: config.model, label: config.model, custom: true });
      catalog = { default: config.model ?? options[0]?.id ?? "", options };
      return true;
    };

    const takesEffort = (id: string, row: OpenRouterModelRow) => config.catalog === "openai" ? OPENAI_REASONING.test(id)
      : openRouter && Array.isArray(row.supported_parameters) && row.supported_parameters.includes("reasoning");
    const apiEffort = (model: string, variant: string | undefined) => {
      const option = catalog.options.find((option) => option.id === model);
      if (variant && variant === option?.quick?.variant) return { reasoning_effort: variant };
      const selected = reasoningFor(model);
      const listed = option?.variants;
      // An OpenAI or OpenRouter level the model no longer lists is left out, as before, so a saved level never fails the turn.
      if (variant && (config.catalog === "openai" || openRouter) && !(selected?.choices ?? listed ?? []).some((choice) => choice.id === variant)) return {};
      const explicit = reasoningBody(selected, variant);
      if (explicit) return explicit;
      if (!variant || !listed?.some((choice) => choice.id === variant)) return {};
      return config.catalog === "openai" ? { reasoning_effort: variant } : openRouter ? { reasoning: { effort: variant } } : {};
    };

    const fetchModels = async () => {
      if (!apiKey) return;
      if (ollamaCandidate && await listOllama()) return;
      if (config.managedModels) return;
      try {
        // Only a server added as LM Studio: any other local server would get a request it never serves.
        const nativeUrl = config.catalog === "lmstudio" ? loopbackLmStudioV1Url(config.url) : null;
        if (nativeUrl) {
          try {
            const native = await fetch(nativeUrl, {
              redirect: "error",
              headers: { authorization: `Bearer ${apiKey}` },
              signal: AbortSignal.timeout(8_000),
            });
            if (native.ok) {
              let parsed: ReturnType<typeof lmStudioV1Catalog> = null;
              try {
                parsed = lmStudioV1Catalog(await readBoundedJson(native, JSON_BODY_LIMIT_BYTES));
              } catch {
                parsed = null;
              }
              if (parsed?.ids.length) {
                const options: ModelCatalog["options"] = parsed.ids.map((id) => {
                  const contextWindow = positiveTokens(parsed.windows.get(id));
                  return { id, label: id, custom: true, ...(contextWindow ? { contextWindow } : {}) };
                });
                if (config.model && !options.some((model) => model.id === config.model)) {
                  options.unshift({ id: config.model, label: config.model, custom: true });
                }
                catalog = {
                  default: config.model ?? options[0]!.id,
                  options,
                };
                return;
              }
            }
          } catch {
            // Native LM Studio catalog unavailable; try OpenAI-compatible /models below.
          }
        }
        const response = await fetch(`${config.url}/models`, {
          redirect: "error",
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok) return;
        type Row = OpenRouterModelRow & Record<string, unknown> & { name?: unknown; created?: unknown; owned_by?: unknown };
        const json = await readBoundedJson(response, JSON_BODY_LIMIT_BYTES) as { data?: Row[] } | Row[];
        let rows = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : [];
        rememberReasoning(reasoningMetadata, rows, (id) => gemini ? geminiChatModelId(id) : id);
        // OpenAI lists its catalog unordered and mixed with non-chat models.
        if (config.catalog === "openai") {
          rows = rows
            .filter((row) => typeof row.id === "string" && isOpenAIChatModel(row.id))
            .sort((a, b) => (typeof b.created === "number" ? b.created : 0) - (typeof a.created === "number" ? a.created : 0));
        }
        const seen = new Set<string>();
        const options: ModelCatalog["options"] = [];
        for (const row of rows) {
          const rawId = typeof row.id === "string" ? row.id : "";
          const id = gemini ? geminiChatModelId(rawId) ?? "" : rawId;
          if (!id || seen.has(id) || isContextName(id)) continue;
          seen.add(id);
          const label = typeof row.name === "string" && row.name.trim() ? row.name : id;
          const contextWindow = advertisedContextWindow(row);
          options.push({
            id,
            label: openRouter ? freeLabel(label, row) : label,
            ...(contextWindow ? { contextWindow } : {}),
            ...(takesEffort(id, row) ? { variants: EFFORT_CHOICES } : {}),
            ...(config.catalog === "openai" || glm ? {} : { custom: true }),
            ...(config.catalog === "openai" ? openAIQuick(id) : {}),
          });
        }
        if (!options.length) return;
        if (openRouter) {
          textOnly = new Set(textOnlyModels(rows));
          for (const option of options) if (textOnly.has(option.id)) option.imageInput = false;
        }
        // llama.cpp serves its configured slot size, which can be below the model's training window; never autoload.
        const servingWindows = new Map<string, number>();
        for (const selected of rows.filter((row) => row.owned_by === "llamacpp" && typeof row.id === "string")) {
          try {
            const url = new URL(config.url);
            url.pathname = url.pathname.replace(/\/v1\/?$/, "").replace(/\/$/, "") + "/props";
            url.searchParams.set("model", String(selected.id));
            url.searchParams.set("autoload", "false");
            const props = await fetch(url, { redirect: "error", headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(3_000) });
            if (!props.ok) continue;
            const json = await readBoundedJson(props, JSON_BODY_LIMIT_BYTES) as { default_generation_settings?: { n_ctx?: unknown } };
            const window = positiveTokens(json.default_generation_settings?.n_ctx);
            const option = options.find((option) => option.id === selected.id);
            if (window && option) {
              option.contextWindow = window;
              servingWindows.set(option.id, window);
            }
          } catch {}
        }
        const freeTools = await freeTier() ? freeToolModels(rows) : [];
        const ordered = freeToolsFirst(options, freeTools);
        if (config.model && !ordered.some((model) => model.id === config.model)) {
          // A single-model llama.cpp server answers any model name with the one model it serves.
          const contextWindow = rows.length === 1 && rows[0].owned_by === "llamacpp" ? servingWindows.get(String(rows[0].id)) : undefined;
          ordered.unshift({ id: config.model, label: config.model, ...(contextWindow ? { contextWindow } : {}), custom: true });
        }
        catalog = { default: config.model ?? freeDefault(freeTools) ?? ordered[0].id, options: ordered };
      } catch {}
    };
    const loading = apiKey ? Promise.all([
      config.model ? null : freeTier().then((free) => {
        if (free && catalog === seeded) catalog = freeFallbackCatalog(seeded);
      }),
      fetchModels(),
    ]) : null;

    const origin = onThisNetwork(config.url) ? config.url.replace(/\/v1$/, "") : null;
    const servedModel = origin ? async (model: string) => {
      if (!await isOllama(origin)) return model;
      const served = await serveWithWindow(origin, model);
      const option = served.window ? catalog.options.find((entry) => entry.id === model) : undefined;
      if (option) option.contextWindow = served.window;
      return served.model;
    } : undefined;

    // The first list says which models can call tools, and is what the engine list shows right after adding Ollama.
    if (loading && isOllamaServer(config)) await Promise.race([loading, new Promise((done) => { setTimeout(done, OLLAMA_FIRST_LIST_MS).unref(); })]);
    let firstGlmList: Promise<unknown> | null = glm && loading ? loading.finally(() => { firstGlmList = null; }) : null;

    const runtime = createOpenAIChatRuntime({
      input,
      driverKind: DRIVER_KIND,
      ...(servedModel ? { servedModel } : {}),
      apiKey,
      apiUrl: config.url,
      tools: config.tools,
      computerUse: true,
      nudgeAnnouncedAction: true,
      models: () => reasoningCatalog(catalog, reasoningFor),
      prepareTurn: (turn, signal) => loading && (turn.variant || isOllamaServer(config)) ? waitForCatalog(loading, signal) : undefined,
      selectedReasoning: (model, variant) => Boolean(variant && fact(model)?.thinking?.choices.includes(variant)),
      refreshModels: async () => { if (firstGlmList) {
          await firstGlmList;
          if (catalog !== seeded) return;
        }
        await fetchModels(); },
      imageInput: (model) => fact(model)?.vision ?? !textOnly.has(model),
      ...(gemini ? { videoBytes: GEMINI_VIDEO_BYTES } : {}),
      toolUse: (model) => fact(model)?.tools ?? true,
      ...(ollamaCandidate ? {
        serverUnavailable: async () => {
          if (!isOllamaServer(config)) return null;
          const status = await checkOllama();
          const reason = ollamaUnavailable(status, config.catalog === "ollama");
          return reason ? { reason, ollama: { state: status.state, url: status.url, ...(status.problem ? { problem: status.problem } : {}) } } : null;
        },
      } : {}),
      modelVariants: true,
      requestBody: (model, messages, stream, variant, threadId, selectedModel) => ({
        model,
        messages,
        stream,
        stream_options: stream ? { include_usage: true } : undefined,
        ...withEffort(thinkingEffort(fact(pickedName(model))?.thinking, variant)),
        ...apiEffort(selectedModel ?? model, variant),
        ...(config.provider && isOpenRouterUrl(config.url)
          ? { provider: { order: [config.provider], allow_fallbacks: false } }
          : {}),
        ...(isOpenRouterUrl(config.url) && isClaudeModel(model) ? openRouterPromptCache(threadId) : {}),
        ...(onThisNetwork(config.url) && !hasNoChatTemplate(model) ? { chat_template_kwargs: KEEP_EARLIER_THINKING } : {}),
      }),
      httpErrorLabel: "upstream",
      missingKeyError: missingKey,
      unavailableReason: missingKey,
      timeoutMs: config.replyWaitMinutes ? config.replyWaitMinutes * 60_000 : idleTimeoutMs(),
      ...(config.customHeaders ? { customHeaders: config.customHeaders } : {}),
      ...(servesLocalModel(config) ? { livenessEveryMs: livenessEveryMs(), localModel: true, ...(config.localConcurrency ? { localConcurrency: config.localConcurrency } : {}) } : {}),
      reasoning: true,
      billing: servesLocalModel(config) ? "local" : "metered",
      includeUsageInCompleted: true,
      retryScale: Number(process.env.FAKE_OPENAI_COMPAT_RETRY_SCALE ?? "1"),
      retriesAfterSilence: true,
      nativeLog: {
        source: "openai-compat.chat.completions",
        outgoing: (_turn, messages, model, tools) => ({
          model,
          messageCount: messages.length,
          tools: tools.map(tool => tool.function.name),
        }),
        incoming: ({ text, reasoning, usage }) => ({
          textLength: text.length,
          reasoningLength: reasoning.length,
          usage,
        }),
      },
    });
    return openRouter && loading ? withOpenRouterTurns(runtime, loading) : runtime;
  },
};
