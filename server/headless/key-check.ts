// `engine set` asks the server to try a key at its provider before it is saved (POST /api/keys/test). A key the provider
// refuses is not saved; a check that could not be made is a warning, and the key is saved.
import { EXIT, HeadlessError } from "./args.ts";
import type { HeadlessClient } from "./client.ts";

type Rec = Record<string, any>;

const PROVIDER_NAMES: Record<string, string> = {
  claude: "Anthropic", openai: "OpenAI", openrouter: "OpenRouter", "openai-compatible": "the provider", xai: "xAI", groq: "Groq",
  greenference: "Greenference", modelgo: "ModelGo", mistral: "Mistral", cerebras: "Cerebras",
};

/** The warning to show when the key could not be checked, or null when the provider took it. Throws when it was refused. */
export async function checkEngineKey(client: HeadlessClient, engine: { kind: string; config: string; key: string; baseUrl?: string }): Promise<string | null> {
  const name = PROVIDER_NAMES[engine.kind] ?? "the provider";
  let verdict: Rec;
  try {
    verdict = await client.json<Rec>("/api/keys/test", { method: "POST", body: JSON.stringify({ provider: engine.config, key: engine.key, ...(engine.baseUrl !== undefined ? { url: engine.baseUrl } : {}) }) });
  } catch (error) {
    const status = (error as { status?: unknown })?.status;
    if (status === 401 || status === 403) throw error;
    return "the key was saved without a check: this server could not check it";
  }
  if (verdict?.ok === true) return null;
  const code = typeof verdict?.status === "number" ? ` (HTTP ${verdict.status})` : "";
  if (verdict?.reason === "rejected") {
    throw new HeadlessError(`${name} refused this key${code}, so it was not saved`, EXIT.failed,
      "copy the whole key again and check it is for this provider. A key with limited permissions can be refused here and still work for chat: add --no-check to save it");
  }
  return verdict?.reason === "unreachable" ? `the key was saved without a check: the server could not reach ${name}`
    : `the key was saved without a check: ${code ? `${name} gave an answer that does not tell${code}` : "the server could not check it"}`;
}
