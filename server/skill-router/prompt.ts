import { createHash } from "node:crypto";

import type { SkillIndexStore, SkillIndexSource, SkillRouter, SkillRouterInput } from "./types.ts";

/** A slow index or provider must not hold a turn open; the full index is used instead. */
export const SKILL_ROUTER_TIMEOUT_MS = 1_500;
const CACHE_ENTRIES = 128;

export interface SkillSelection {
  /** Ranked names, at most SELECTION_LIMIT. `routed: false` means keep the full index. */
  names: readonly string[];
  routed: boolean;
}

/** A room turn routes by its active assignment, then the message or mention that started it. */
export function skillRoutingText(parts: { assignment?: string; latest?: string; turn: string }): string {
  return [parts.assignment, parts.latest, parts.turn].map((part) => part?.trim()).find(Boolean) ?? "";
}

/**
 * Runs the router for one turn and remembers its answer by index content and message, so
 * `route`'s repeat suppression never changes what an identical turn is shown.
 */
export function createSkillPromptRouter(options: {
  router: SkillRouter;
  store: Pick<SkillIndexStore, "sources">;
  timeoutMs?: number;
}): { select(input: SkillRouterInput): Promise<SkillSelection> } {
  const timeoutMs = options.timeoutMs ?? SKILL_ROUTER_TIMEOUT_MS;
  const cache = new Map<string, readonly string[]>();

  function version(botId: string): string {
    try {
      return hash(options.store.sources(botId).map(sourceKey));
    } catch {
      return "unavailable";
    }
  }

  function remember(key: string, names: readonly string[]): void {
    cache.delete(key);
    cache.set(key, names);
    const oldest = cache.keys().next().value;
    if (cache.size > CACHE_ENTRIES && oldest !== undefined) cache.delete(oldest);
  }

  return {
    async select(input) {
      const message = input.message.trim();
      if (!message) return { names: [], routed: false };
      const indexVersion = version(input.botId);
      const key = [input.botId, input.threadId ?? "", indexVersion, hash([message])].join("\u0000");
      const cached = cache.get(key);
      if (cached) return { names: cached, routed: true };
      let abandoned = false;
      // The router asks before it records pointers, so a timed-out or stale answer leaves the next turn's pool alone.
      const keep = () => !abandoned && version(input.botId) === indexVersion;
      const result = await withinTimeout(options.router.route({ ...input, keep }), timeoutMs, () => { abandoned = true; });
      if (!result || (!result.pointers.length && result.mode !== "embedding")) return { names: [], routed: false };
      // The assignments moved while the router ran: its names belong to the old index, so fall back to the full one.
      if (version(input.botId) !== indexVersion) return { names: [], routed: false };
      const names = result.pointers.map((pointer) => pointer.name);
      remember(key, names);
      return { names, routed: true };
    },
  };
}

function sourceKey(source: SkillIndexSource): string {
  return `${source.name}\u0000${source.description}\u0000${source.bodyExcerpt ?? ""}`;
}

function hash(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0001")).digest("hex");
}

function withinTimeout<T>(work: Promise<T>, ms: number, onAbandon?: () => void): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { onAbandon?.(); resolve(null); }, ms);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}
