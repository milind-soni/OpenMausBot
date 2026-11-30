import type { AppConfig } from "../config.ts";
import { skillRouterEnabled } from "../config.ts";
import { skillIndexSources } from "../skill-router/index-sources.ts";
import { createSkillIndexStore, invalidateOnAssignedSkills } from "../skill-router/index-store.ts";
import { createConfiguredSkillEmbeddingProvider } from "../skill-router/openai-provider.ts";
import { createSkillPromptRouter, skillRoutingText } from "../skill-router/prompt.ts";
import { createSkillRouter } from "../skill-router/router.ts";
import type { SkillIndexSource } from "../skill-router/types.ts";

export interface SkillRoutingHostDeps {
  store: {
    bot(id: string): { assignedSkills?: readonly string[] } | null;
    onChange(listener: (change: { type: string; botId?: string }) => void): unknown;
  };
  cfg: () => AppConfig;
  /** Whether the shared skills library is on: a bot's assignments then narrow the index. */
  libraryOn: () => boolean;
}

/** The per-turn skill router: it picks the few skills a turn needs, and nothing when it is off. */
export function createSkillRoutingHost(deps: SkillRoutingHostDeps): {
  names(botId: string, threadId: string, message: string): Promise<readonly string[] | undefined>;
  roomNames(botId: string, threadId: string, turn: string, assignment?: string, latest?: string): Promise<readonly string[] | undefined>;
} {
  const provider = createConfiguredSkillEmbeddingProvider(deps.cfg());
  const index = createSkillIndexStore({
    provider,
    loadBotSkills: (botId): SkillIndexSource[] => {
      const live = deps.store.bot(botId);
      return live ? skillIndexSources(botId, deps.libraryOn() ? live.assignedSkills ?? [] : undefined) : [];
    },
  });
  invalidateOnAssignedSkills(deps.store, (botId) => index.invalidate(botId));
  const prompt = createSkillPromptRouter({ router: createSkillRouter({ provider, store: index }), store: index });
  let libraryMode = deps.libraryOn();
  async function names(botId: string, threadId: string, message: string): Promise<readonly string[] | undefined> {
    if (!skillRouterEnabled(deps.cfg())) return undefined;
    // Turning the library on or off changes which skills a bot has, and the index caches them: rebuild on the switch.
    if (deps.libraryOn() !== libraryMode) { libraryMode = deps.libraryOn(); index.invalidate(botId); }
    const selection = await prompt.select({ botId, threadId, message });
    return selection.routed ? selection.names : undefined;
  }
  return {
    names,
    roomNames: (botId, threadId, turn, assignment, latest) => names(botId, threadId, skillRoutingText({ assignment, latest, turn })),
  };
}
