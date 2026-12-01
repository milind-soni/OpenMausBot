// Work an AI's usage limit stopped, set up to carry on once that limit resets when the person turned Continue by itself on:
// a direct conversation continues itself, and a Chief's conversation is woken to pick up what a teammate's limit stopped.
// The person's Stop in that conversation ends what this set up.
import type { AppConfig } from "../config.ts";
import type { HandoffView } from "../coordinator.ts";
import { continueAfterReset, setUpAutomatically, type ContinueAfterReset, type LimitResetRouteDeps, type ResetWait } from "../routes/limit-resets.ts";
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

const STOPPED: ContinueAfterReset = { ok: false, status: 409, error: "The person stopped this conversation." };

export function createContinueAfterLimit(deps: ContinueAfterLimitDeps) {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((line, error) => console.warn(line, error));
  const ready = () => {
    const limits = deps.limits();
    return limits && continueAfterLimitEnabled(deps.cfg()) ? limits : undefined;
  };
  /** Set-ups under way, by conversation and engine: the existing-routine check and the routine's creation are an await apart,
   * so a second request for the same wait joins the first instead of making another. */
  const pending = new Map<string, { threadId: string; stopped: boolean; made: Promise<ContinueAfterReset> }>();

  function setUp(limits: LimitResetRouteDeps, botId: string, threadId: string, wait?: ResetWait): Promise<ContinueAfterReset> {
    const key = JSON.stringify([botId, threadId, wait?.engine ?? limits.threadEngine(botId, threadId) ?? ""]);
    const joined = pending.get(key);
    if (joined) return joined.made;
    const entry = { threadId, stopped: false, made: Promise.resolve(STOPPED) };
    entry.made = continueAfterReset(limits, botId, threadId, undefined, wait, !wait).then((made) => {
      // A Stop that came while this was being set up ends it too.
      if (!entry.stopped) return made;
      if (made.ok && made.routine && setUpAutomatically(made.routine)) limits.routines.remove(made.routine.id);
      return STOPPED;
    }).finally(() => pending.delete(key));
    pending.set(key, entry);
    return entry.made;
  }

  return {
    /** A direct turn of `botId` failed: with the setting on and the engine's reset ahead, the conversation continues after it. */
    turnStopped(botId: string, threadId: string, flags: LimitFlags | undefined): void {
      const limits = ready(), resetsAt = engineReset(flags);
      if (!limits || !resetsAt || resetsAt <= now()) return;
      void setUp(limits, botId, threadId).then((made) => { if (!made.ok) warn("continue after limit:", made.error); },
        (error) => warn("continue after limit:", error));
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
        const made = await setUp(limits, node.botId, node.threadId, { engine: limit.engine, who });
        if (!made.ok) warn("pick up after a teammate's limit:", made.error);
        return made.ok;
      } catch (error) {
        warn("pick up after a teammate's limit:", error);
        return false;
      }
    },

    /** The person stopped `threadId`: what this set up to carry its work on after a limit ends, waiting or still being set up.
     * The person's own Continue stays. */
    stopped(threadId: string): void {
      for (const entry of pending.values()) if (entry.threadId === threadId) entry.stopped = true;
      const limits = deps.limits();
      if (!limits) return;
      const ending = limits.routines.listRoutines().filter((routine) => routine.enabled && routine.sourceThreadId === threadId && setUpAutomatically(routine));
      for (const routine of ending) limits.routines.remove(routine.id);
    },
  };
}
