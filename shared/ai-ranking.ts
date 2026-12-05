// Which of a person's AIs a new bot uses, and which one the welcome offers first: one ranking for the server's new-bot
// default and the welcome. A Claude account, then a ChatGPT plan, then Gemini, then Grok, then every other AI in the
// order the app lists them; OpenCode running only its free no-login models comes last, as a backup.

export interface RankableAi {
  driverKind: string;
  /** A custom endpoint someone configured is a bring-your-own engine, not the provider's own plan. */
  access?: string;
  snapshot?: { freeFallback?: boolean };
}

/** What a test message through an AI showed: `untestable` is an AI with no one-off call to send one, trusted as before. */
export type AiTestState = "testing" | "passed" | "failed" | "untestable";
/** Why a test message failed, as a word from a fixed list: never the provider's text. */
export const AI_TEST_REASONS = [
  "signed_out", "timeout", "empty", "credits", "usage_limit", "rate_limit", "overloaded", "server", "tool_schema", "tool_count",
  "image_content", "model_no_route", "refused", "other",
] as const;
export type AiTestReason = (typeof AI_TEST_REASONS)[number];

const TIERS: Readonly<Record<string, number>> = {
  claudeAgent: 0,
  codex: 1,
  geminiAgent: 2,
  antigravityAgent: 2,
  grokBuild: 3,
  // Grok (SuperGrok), the Grok CLI: after Grok Build, which stays the default where both are ready.
  grokAgent: 3.5,
  grok: 3,
};
const OTHER = 4;
const FREE_FALLBACK = 5;

/** Ready only through OpenCode's free models: no login, no subscription, no key of the person's own. */
export function freeFallback(instance: RankableAi): boolean {
  return instance.snapshot?.freeFallback === true;
}

function tier(instance: RankableAi): number {
  if (freeFallback(instance)) return FREE_FALLBACK;
  // Same driver, but not the provider's own plan: a new bot still starts on the plan someone already has.
  if (instance.access === "custom") return OTHER;
  return TIERS[instance.driverKind] ?? OTHER;
}

/** A new list, best first; AIs of one kind keep the order they came in. */
export function rankAis<T extends RankableAi>(instances: readonly T[]): T[] {
  return instances.map((instance, index) => ({ instance, index, tier: tier(instance) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map(({ instance }) => instance);
}

interface SignInSnapshot {
  state: string;
  authenticated?: boolean;
  account?: { email?: string; organization?: string; method?: string };
  chatgptPlan?: boolean;
  freeFallback?: boolean;
}

/** Who an AI is signed in as: a test result holds until this changes. */
export function aiSignInKey(snapshot: SignInSnapshot): string {
  return JSON.stringify([
    snapshot.state, snapshot.authenticated ?? null, snapshot.account?.email ?? null, snapshot.account?.organization ?? null,
    snapshot.account?.method ?? null, snapshot.chatgptPlan === true, snapshot.freeFallback === true,
  ]);
}
