import { EventEmitter } from "node:events";

import { skillLibraryEvents } from "../skill-library.ts";
import type {
  EmbeddingProvider, SkillIndexEntry, SkillIndexScope, SkillIndexSource, SkillIndexStore,
} from "./types.ts";

export interface SkillIndexStoreOptions {
  provider: EmbeddingProvider;
  loadBotSkills: (botId: string) => readonly SkillIndexSource[];
  loadGlobalSkills?: () => readonly SkillIndexSource[];
  /** Defaults to the skills library's invalidate events; false keeps the store independent. */
  events?: EventEmitter | false;
}

type ScopedSource = SkillIndexSource & { scope: SkillIndexScope };

export function createSkillIndexStore(options: SkillIndexStoreOptions): SkillIndexStore {
  const provider = options.provider;
  const events = options.events === undefined ? skillLibraryEvents : options.events;
  const botSources = new Map<string, ScopedSource[]>();
  const indexCache = new Map<string, { key: string; entries: readonly SkillIndexEntry[] }>();
  const pending = new Map<string, Promise<readonly SkillIndexEntry[]>>();
  // Keyed by embedded text, so a rebuild only pays for skills whose text changed.
  const vectors = new Map<string, readonly number[]>();
  let globalSources: ScopedSource[] | null = null;
  let dimensions: number | null = null;
  let generation = 0;

  function loadSources(botId: string): ScopedSource[] {
    const cached = botSources.get(botId);
    if (cached) return cached;
    const own = scoped(options.loadBotSkills(botId), "bot");
    const ownNames = new Set(own.map((source) => source.name));
    globalSources ??= scoped(options.loadGlobalSkills?.() ?? [], "global");
    const merged = [...own, ...globalSources.filter((source) => !ownNames.has(source.name))];
    botSources.set(botId, merged);
    return merged;
  }

  async function build(botId: string, sources: readonly ScopedSource[], startedAt: number): Promise<readonly SkillIndexEntry[]> {
    const texts = sources.map(embeddingText);
    const missing = [...new Set(texts.filter((text) => !vectors.has(text)))];
    if (missing.length) {
      const embedded = await provider.embed(missing);
      if (embedded.length !== missing.length) {
        throw new Error(`embedding provider returned ${embedded.length} vectors for ${missing.length} texts`);
      }
      missing.forEach((text, index) => {
        const vector = embedded[index]!;
        if (!vector.length || !vector.every(Number.isFinite)) throw new Error("embedding provider returned an empty or non-finite vector");
        if (dimensions === null) dimensions = vector.length;
        else if (vector.length !== dimensions) throw new Error("embedding provider changed vector dimensions");
        vectors.set(text, vector);
      });
    }
    const entries = sources.map((source, index) => ({ ...source, text: texts[index]!, embedding: vectors.get(texts[index]!)! }));
    if (startedAt === generation) indexCache.set(botId, { key: contentKey(sources), entries });
    return entries;
  }

  function invalidate(botId?: string): void {
    generation += 1;
    if (botId === undefined) {
      globalSources = null;
      botSources.clear();
      indexCache.clear();
      pending.clear();
      return;
    }
    botSources.delete(botId);
    indexCache.delete(botId);
    pending.delete(botId);
  }

  const listener = (event: unknown): void => {
    const botIds = event && typeof event === "object" ? (event as { botIds?: unknown }).botIds : undefined;
    if (Array.isArray(botIds) && botIds.length && botIds.every((id) => typeof id === "string")) {
      for (const botId of botIds) invalidate(botId);
    } else {
      invalidate();
    }
  };
  if (events) events.on("invalidate", listener);

  return {
    sources: loadSources,
    index(botId) {
      const sources = loadSources(botId);
      const key = contentKey(sources);
      const cached = indexCache.get(botId);
      if (cached?.key === key) return Promise.resolve(cached.entries);
      const running = pending.get(botId);
      if (running) return running;
      const startedAt = generation;
      const building = build(botId, sources, startedAt).finally(() => {
        if (pending.get(botId) === building) pending.delete(botId);
      });
      pending.set(botId, building);
      return building;
    },
    invalidate,
    dispose() {
      if (events) events.off("invalidate", listener);
    },
  };
}

/** Drops a bot's cached index when its stored skill assignment changes; `patchBot` emits a bot change for every write. */
export function invalidateOnAssignedSkills(
  store: {
    onChange(listener: (change: { type: string; botId?: string }) => void): unknown;
    bot(id: string): { assignedSkills?: readonly string[] } | null;
  },
  invalidate: (botId: string) => void,
): void {
  const assigned = new Map<string, string>();
  store.onChange((change) => {
    if (change.type !== "bot" || !change.botId) return;
    const current = (store.bot(change.botId)?.assignedSkills ?? []).join("\u0000");
    if (assigned.has(change.botId) && assigned.get(change.botId) === current) return;
    assigned.set(change.botId, current);
    invalidate(change.botId);
  });
}

function scoped(sources: readonly SkillIndexSource[], scope: SkillIndexScope): ScopedSource[] {
  return sources.filter((source) => source.name.trim()).map((source) => ({ ...source, scope }));
}

function embeddingText(source: SkillIndexSource): string {
  return [source.name, source.description, source.bodyExcerpt ?? ""].filter((part) => part.trim()).join("\n");
}

function contentKey(sources: readonly ScopedSource[]): string {
  return sources.map((source) => `${source.scope}\u0000${source.name}\u0000${source.description}\u0000${source.bodyExcerpt ?? ""}`).join("\u0001");
}
