// A bot's chat on the ChatGPT login Codex is signed in to, the one images use, sent to the Codex Responses endpoint.
// Adapted from hermes-agent (MIT) 66f987f4, agent/codex_headers.py (identity and workspace headers),
// agent/model_metadata.py (the account's model catalog) and agent/transports/codex.py (the Codex-backend request).
import { z } from "zod";
import type { ModelCatalog, ProviderDriver } from "../contracts.ts";
import { chatgptImageHeaders, chatgptImageSignIn, samePersonAfterRenewal, type ChatGptSignIn } from "../chatgpt-image-sign-in.ts";
import { codexLimitFacts, codexPlanModelRefused, codexPlanUnsupportedInput, codexUserError } from "./codex-errors.ts";
import { createOpenAIChatRuntime } from "./openai-chat.ts";

const API_URL = "https://chatgpt.com/backend-api/codex";
// hermes-agent agent/model_metadata.py: the newest client version lists every model the account may use, and "0.0.0"
// answers when the backend refuses out-of-sequence versions.
const CATALOG_CLIENT_VERSIONS = ["99.0.0", "0.0.0"];
const MODELS_RETRY_MS = 60_000;
const configSchema = z.object({
  /** The Codex CLI whose login this uses and which renews it; Codex's own path when unset. */
  codexCli: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  tools: z.boolean().optional(),
});
type ChatGptChatConfig = z.output<typeof configSchema>;

const decodeConfig = (raw: unknown): ChatGptChatConfig => configSchema.parse(raw ?? {});

const SIGN_IN = "Connect ChatGPT on Codex in Settings → AI → Providers to use ChatGPT sign-in.";
const SIGN_IN_REFUSED = "ChatGPT did not accept Codex's sign-in. Connect ChatGPT on Codex again in Settings → AI → Providers.";
const USAGE_LIMIT = "ChatGPT's usage limit for your plan was reached. Try again later, or choose another provider.";
const RENEWAL_FAILED = "Your ChatGPT sign-in has expired and Codex could not renew it. Connect ChatGPT on Codex again in Settings → AI → Providers.";

function refusedParam(body: string): string | undefined {
  try {
    const param = (JSON.parse(body) as { error?: { param?: unknown } }).error?.param;
    return typeof param === "string" && /^[\w.[\]-]{1,80}$/.test(param) ? `"${param}"` : undefined;
  } catch { return undefined; }
}

/** What the person reads when ChatGPT refuses a request on the Codex login; undefined keeps the HTTP line. */
export function chatgptPlanRefusal(status: number, body: string): string | undefined {
  if (codexPlanUnsupportedInput(body, "plan")) return `ChatGPT sign-in does not support ${refusedParam(body) ?? "part of this request"} yet. Choose another provider for this message.`;
  if (status === 429 || body.includes("usage_limit_reached")) return USAGE_LIMIT;
  if (codexPlanModelRefused(body, "plan") || body.includes("provider_not_configured")) return codexUserError(body, "plan");
  if (status === 401) return SIGN_IN_REFUSED;
  if (status === 403) return "ChatGPT did not authorize this request. Check this account's plan permissions in ChatGPT Settings.";
  return undefined;
}

/** Who is asking, as OpenAI asks third-party harnesses to say, and which ChatGPT workspace the token belongs to. */
function codexIdentity(token: string, threadId?: string): Record<string, string> {
  const headers = chatgptImageHeaders({ token, accountId: null });
  const pick = (name: string) => (headers[name] ? { [name]: headers[name] } : {});
  return { ...pick("originator"), ...pick("user-agent"), ...pick("ChatGPT-Account-ID"), ...pick("x-openai-internal-codex-residency"), ...(threadId ? { session_id: threadId } : {}) };
}

export async function codexCatalog(token: string, fetchImpl: typeof fetch = fetch): Promise<ModelCatalog> {
  for (const version of CATALOG_CLIENT_VERSIONS) {
    const response = await fetchImpl(`${API_URL}/models?client_version=${version}`, { headers: { authorization: `Bearer ${token}`, ...codexIdentity(token) }, redirect: "error" });
    if (!response.ok) { await response.body?.cancel().catch(() => undefined); continue; }
    const body = await response.json().catch(() => null) as { models?: unknown } | null;
    const options: ModelCatalog["options"] = [];
    for (const entry of Array.isArray(body?.models) ? body.models : []) {
      const row = entry as Record<string, unknown> | null;
      const slug = typeof row?.slug === "string" ? row.slug.trim() : "";
      if (!slug || /[\s\p{Cc}]/u.test(slug) || slug.length > 256 || row?.visibility === "hide" || options.some((option) => option.id === slug)) continue;
      options.push({ id: slug, label: typeof row?.display_name === "string" && row.display_name.trim() ? row.display_name.trim().slice(0, 256) : slug });
    }
    if (options.length) return { default: options[0]!.id, options };
  }
  return { default: "", options: [] };
}

export const ChatGptChatDriver: ProviderDriver<ChatGptChatConfig> = {
  driverKind: "chatgptChat",
  metadata: { displayName: "ChatGPT sign-in", supportsMultipleInstances: true, access: "subscription" },
  models: { default: "", options: [] },
  decodeConfig,
  defaultConfig: () => decodeConfig({}),
  async create(input) {
    const { config } = input;
    const read = (): ChatGptSignIn | null => chatgptImageSignIn({ codex: { driver: "codex", config: config.codexCli ? { cli: config.codexCli } : {} } });
    const current = async (): Promise<ChatGptSignIn> => {
      const signIn = read();
      if (!signIn) throw new Error(SIGN_IN);
      if (!signIn.expired) return signIn;
      await signIn.refresh().catch(() => undefined);
      const renewed = read();
      if (!renewed || renewed.expired || !samePersonAfterRenewal(signIn, renewed)) throw new Error(RENEWAL_FAILED);
      return renewed;
    };
    let catalog: ModelCatalog = { default: "", options: [] };
    const withConfiguredModel = (found: ModelCatalog): ModelCatalog =>
      config.model && found.options.some((option) => option.id === config.model) ? { ...found, default: config.model } : found;
    let refreshing: Promise<void> | null = null, askedAt = 0;
    const refreshModels = () => refreshing ??= current().then((signIn) => codexCatalog(signIn.token)).then((found) => { catalog = withConfiguredModel(found); }, () => {}).finally(() => { refreshing = null; });
    if (read()) void refreshModels();
    const runtime = createOpenAIChatRuntime({
      input, driverKind: "chatgptChat", apiKey: "", apiUrl: API_URL,
      signIn: {
        accessToken: async () => (await current()).token,
        headers: codexIdentity,
        snapshot: async () => {
          const signIn = read();
          if (!signIn) return { state: "unavailable", reason: SIGN_IN };
          return { state: "available", authenticated: true, version: null, billing: "subscription", ...(signIn.user ? { account: { method: "login" as const, email: signIn.user.email } } : {}) };
        },
      },
      responsesOnly: true,
      tools: config.tools, models: () => catalog, refreshModels, reasoning: true, computerUse: true,
      requestBody: (model, messages, stream) => ({ model, messages, stream }),
      httpErrorLabel: "ChatGPT",
      plainRefusal: chatgptPlanRefusal,
      failureFacts: (failure) => failure === SIGN_IN_REFUSED || failure === RENEWAL_FAILED ? { setup: true } : failure === USAGE_LIMIT ? { limit: "engine" } : codexLimitFacts(failure, "plan"),
      missingKeyError: SIGN_IN,
      unavailableReason: SIGN_IN,
      timeoutMs: 180_000,
      nativeLog: {
        source: "chatgpt.responses",
        outgoing: (_turn, messages, model) => ({ model, messageCount: messages.length }),
        incoming: ({ text, reasoning, usage }) => ({ textLength: text.length, reasoningLength: reasoning.length, usage }),
      },
    });
    return {
      ...runtime,
      get models() {
        if (!catalog.options.length && Date.now() - askedAt > MODELS_RETRY_MS && read()) { askedAt = Date.now(); void refreshModels(); }
        return catalog;
      },
    };
  },
};
