/** Turns text into vectors for the skill index and each turn's message. */
export interface EmbeddingProvider {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

/** One skill as its loader sees it: SKILL.md frontmatter plus a short body excerpt. */
export interface SkillIndexSource {
  name: string;
  description: string;
  bodyExcerpt?: string;
}

export type SkillIndexScope = "bot" | "global";

/** A skill with its embedded text, ready to compare against a turn's message. */
export interface SkillIndexEntry extends SkillIndexSource {
  scope: SkillIndexScope;
  text: string;
  embedding: readonly number[];
}

/** A short pointer offered instead of the skill's full body. */
export interface SkillPointer {
  name: string;
  description: string;
  score: number;
}

export interface SkillRouterInput {
  botId: string;
  message: string;
  /** Conversation whose recent pointers stay out of the candidate pool. Defaults to botId. */
  threadId?: string;
  /** False skips embeddings and ranks by shared words instead. Defaults to true. */
  enabled?: boolean;
  /** False once the caller no longer wants this answer (it timed out or the index moved): do not record pointers. */
  keep?: () => boolean;
}

export type SkillRouterFallbackReason = "disabled" | "provider-error";

export interface SkillRouterResult {
  pointers: SkillPointer[];
  mode: "embedding" | "fallback" | "none";
  reason?: SkillRouterFallbackReason | "empty-message" | "no-skills";
}

/**
 * Holds the bot's embedded skill index. `sources` is synchronous so the router
 * can still rank by words when the embedding provider is down.
 */
export interface SkillIndexStore {
  sources(botId: string): readonly SkillIndexSource[];
  index(botId: string): Promise<readonly SkillIndexEntry[]>;
  /** Drop one bot's cache, or every bot's and the global cache. */
  invalidate(botId?: string): void;
  dispose(): void;
}

export interface SkillRouter {
  route(input: SkillRouterInput): Promise<SkillRouterResult>;
  /** Forget the pointers and turn count for one conversation, or all of them. */
  resetThread(threadId?: string): void;
}
