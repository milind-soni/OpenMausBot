// Which engines make pictures with a tool of their own, under the person's own sign-in, with no picture provider set
// up in the app. Read from the engine's status, so the bot's instructions and the Images settings say the same thing.

/** What a signed-in engine instance reports about itself (the server's snapshot, the client's InstanceInfo). */
export interface EngineImageFacts {
  driverKind: string;
  access?: "subscription" | "custom" | "api";
  snapshot?: {
    state?: "available" | "unavailable";
    authenticated?: boolean;
    /** The in-app "Continue with ChatGPT" plan sign-in, not Codex's own login. */
    chatgptPlan?: boolean;
    account?: { method?: "login" | "api-key" | "token" };
    billing?: "metered" | "subscription" | "local";
  };
}

/** An engine's own picture tool, by the name the engine gives it. */
export interface EngineImageTool {
  engine: "codex" | "grok";
  /** The tool names the model sees. */
  tools: readonly string[];
}

/**
 * Codex's `image_gen.imagegen` tool, in codex-cli 0.146.0 and 0.167.0 (`codex-rs/core/src/tools/spec_plan.rs`
 * `image_generation_available`): offered only on the `openai` provider with Codex's own ChatGPT login (not a Free plan,
 * not an API key, not a custom provider). The in-app ChatGPT plan sign-in runs Codex on a custom provider, which that
 * check refuses, and OpenAI's terms for that sign-in leave image generation out.
 * Grok's `image_gen` / `image_edit` (grok-build 1.0.45, `media_tool_config.rs`) run under its grok.com sign-in; a free
 * or X Basic account gets a line asking it to upgrade instead of a picture.
 */
export function engineImageTool(facts: EngineImageFacts): EngineImageTool | null {
  const snapshot = facts.snapshot;
  if (facts.access === "api" || facts.access === "custom" || snapshot?.state === "unavailable" || snapshot?.authenticated !== true) return null;
  if (facts.driverKind === "codex") {
    if (snapshot.chatgptPlan || snapshot.billing === "metered" || snapshot.billing === "local" || snapshot.account?.method === "api-key") return null;
    return { engine: "codex", tools: ["image_gen.imagegen"] };
  }
  if (facts.driverKind === "grokAgent") return { engine: "grok", tools: ["image_gen", "image_edit"] };
  return null;
}

const NO_PICTURE_SIGN_INS: ReadonlySet<string> = new Set(["claudeAgent", "geminiAgent", "antigravityAgent"]);

/** A signed-in subscription that makes no pictures by itself: a bot on it needs a picture provider in the app. */
export function signInWithoutPictures(facts: EngineImageFacts): boolean {
  const snapshot = facts.snapshot;
  if (facts.access === "api" || facts.access === "custom" || snapshot?.state === "unavailable" || snapshot?.authenticated !== true) return false;
  return NO_PICTURE_SIGN_INS.has(facts.driverKind) || (facts.driverKind === "codex" && snapshot.chatgptPlan === true);
}
