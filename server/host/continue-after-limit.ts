// Work an AI's usage limit stopped, set up to carry on once that limit resets when the person turned Continue by itself on:
// a direct conversation continues itself, and a Chief's conversation is woken to pick up what a teammate's limit stopped.
import type { AppConfig } from "../config.ts";
import type { HandoffView } from "../coordinator.ts";
import { continueAfterReset, type LimitResetRouteDeps } from "../routes/limit-resets.ts";
import type { UsageLimitStop } from "../runtime/types.ts";

/** Continue by itself, Settings → AI: off unless true. */
export const continueAfterLimitEnabled = (cfg: Pick<AppConfig, "features">): boolean => cfg.features?.continueAfterLimit === true;

/** The engine's own words about a refused turn: which limit (absent when it named none) and when it resets. */
export interface LimitFlags { limit?: string; limitResetsAt?: number }

export interface ContinueAfterLimitDeps {
  cfg: () => Pick<AppConfig, "features">;
  /** Undefined until the routines are up: a turn that settles before then sets nothing up for a reset. */
  limits: () => LimitResetRouteDeps | undefined;
  botOfThread: (threadId: string) => string | undefined;
  botName: (botId: string) => string | undefined;
  /** The engine instance a conversation's turns run on now. */
  engineOf: (botId: string, threadId: string) => string | undefined;
  now?: () => number;
  warn?: (line: string, error: unknown) => void;
}

/** When the engine's own limit resets: a model's own limit or its credits reset on their own clock, which no automation
 * waits for. */
const engineReset = (flags: LimitFlags | undefined) => (flags?.limit ?? "engine") === "engine" ? flags?.limitResetsAt : undefined;

export function createContinueAfterLimit(deps: ContinueAfterLimitDeps) {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((line, error) => console.warn(line, error));
  const ready = () => {
    const limits = deps.limits();
    return limits && continueAfterLimitEnabled(deps.cfg()) ? limits : undefined;
  };
  return {
    /** A direct turn of `botId` failed: with the setting on and the engine's reset ahead, the conversation continues after it. */
    async turnStopped(botId: string, threadId: string, flags: LimitFlags | undefined, notice?: (threadId: string, text: string) => void, continued?: Promise<boolean>): Promise<void> {
      const limits = ready(), resetsAt = engineReset(flags);
      if (!limits || !resetsAt || resetsAt <= now()) return;
      try {
        const engine = limits.threadEngine(botId, threadId);
        const made = await continueAfterReset(limits, botId, threadId);
        if (made.ok || made.status === 404) return;
        if (notice) {
          const warning = limits.routines.resetWarning({ type: "limit_reset", engine });
          if (warning) {
            if (!(await continued) && limits.threadTitle(botId, threadId) !== null) notice(threadId, warning);
            return;
          }
        }
        warn("continue after limit:", made.error);
      } catch (error) {
        warn("continue after limit:", error);
      }
    },

    /** What a hand-off's failure carries when its AI's usage limit refused the turn; `refusedOn`, the engine that refused it,
     * when the caller knows it. */
    usageLimitStop(threadId: string, flags: LimitFlags | undefined, refusedOn?: string): { usageLimit?: UsageLimitStop } {
      if (flags?.limit === undefined && flags?.limitResetsAt === undefined) return {};
      const botId = deps.botOfThread(threadId), engine = refusedOn ?? (botId ? deps.engineOf(botId, threadId) : undefined), resetsAt = engineReset(flags);
      return { usageLimit: { ...(resetsAt ? { resetsAt } : {}), ...(engine ? { engine } : {}) } };
    },

    /** `node` resumes after `child`'s AI usage limit stopped what it handed out: whether `node`'s conversation is woken once
     * that limit resets, true only once that automation is set up. Only the person's own conversation is: a teammate's
     * work thread, woken after its own assignment settled, would report to nobody. */
    async usageLimited(node: HandoffView, child: HandoffView, limit: UsageLimitStop): Promise<boolean> {
      const limits = ready();
      if (node.parentId || !limits || !limit.engine || !limit.resetsAt || limit.resetsAt <= now()) return false;
      if (limits.threadTitle(node.botId, node.threadId) === null) return false;
      const who = deps.botName(child.botId) ?? "a teammate";
      try {
        const made = await continueAfterReset(limits, node.botId, node.threadId, undefined, { engine: limit.engine, who });
        if (!made.ok) warn("pick up after a teammate's limit:", made.error);
        return made.ok;
      } catch (error) {
        warn("pick up after a teammate's limit:", error);
        return false;
      }
    },
  };
}
