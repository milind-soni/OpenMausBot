import { rankSkills } from "../../shared/skill-fit.ts";
import type {
  EmbeddingProvider, SkillIndexEntry, SkillIndexStore, SkillPointer, SkillRouter, SkillRouterFallbackReason, SkillRouterInput,
  SkillRouterResult,
} from "./types.ts";

export const SELECTION_LIMIT = 3;
export const DEDUP_TURNS = 4;
const SIGMA_THRESHOLD = 1.5;
const ABSOLUTE_FLOOR = 0.35;
const RERANK_MIN_CANDIDATES = 4;
const RERANK_MAX_TOP = 0.65;
const RERANK_MAX_SPREAD = 0.1;
const RERANK_LEXICAL_WEIGHT = 0.05;
const MAX_CONVERSATIONS = 100;

interface ScoredEntry {
  entry: SkillIndexEntry;
  score: number;
  rerank?: number;
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  let dot = 0;
  let leftLength = 0;
  let rightLength = 0;
  for (let index = 0; index < left.length && index < right.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    dot += a * b;
    leftLength += a * a;
    rightLength += b * b;
  }
  return leftLength && rightLength ? dot / Math.sqrt(leftLength * rightLength) : 0;
}

/**
 * The gate counts every scored skill in scope, not only the ones over the
 * threshold: mean + 1.5 sigma usually trims a tight cluster to its best
 * score, so four threshold survivors spread under 0.10 rarely exist.
 */
export function shouldRerank(scores: readonly number[]): boolean {
  if (scores.length < RERANK_MIN_CANDIDATES) return false;
  const top = Math.max(...scores);
  return top < RERANK_MAX_TOP && top - Math.min(...scores) < RERANK_MAX_SPREAD;
}

export function createSkillRouter(options: { provider: EmbeddingProvider; store: SkillIndexStore }): SkillRouter {
  const turns = new Map<string, number>();
  const suggested = new Map<string, Map<string, number>>();

  function beginTurn(conversation: string): number {
    const turn = (turns.get(conversation) ?? 0) + 1;
    turns.set(conversation, turn);
    if (turns.size <= MAX_CONVERSATIONS) return turn;
    let oldest: string | null = null;
    let oldestTurn = Number.POSITIVE_INFINITY;
    for (const [key, value] of turns) {
      if (value < oldestTurn && key !== conversation) {
        oldest = key;
        oldestTurn = value;
      }
    }
    if (oldest) {
      turns.delete(oldest);
      suggested.delete(oldest);
    }
    return turn;
  }

  function suppressed(conversation: string, turn: number): Set<string> {
    const names = new Set<string>();
    const byName = suggested.get(conversation);
    if (!byName) return names;
    for (const [name, suggestedAt] of byName) {
      if (turn - suggestedAt < DEDUP_TURNS) names.add(name);
      else byName.delete(name);
    }
    return names;
  }

  function markSuggested(conversation: string, turn: number, pointers: readonly SkillPointer[]): void {
    if (!pointers.length) return;
    let byName = suggested.get(conversation);
    if (!byName) {
      byName = new Map();
      suggested.set(conversation, byName);
    }
    for (const pointer of pointers) byName.set(pointer.name, turn);
  }

  function fallback(
    input: SkillRouterInput,
    reason: SkillRouterFallbackReason,
    conversation: string,
    turn: number,
  ): SkillRouterResult {
    try {
      const excluded = suppressed(conversation, turn);
      const pointers = rankSkills(options.store.sources(input.botId), input.message)
        .filter((skill) => !excluded.has(skill.name))
        .slice(0, SELECTION_LIMIT)
        .map((skill) => ({ name: skill.name, description: skill.description, score: 0 }));
      if (input.abandoned?.() !== true) markSuggested(conversation, turn, pointers);
      return { pointers, mode: "fallback", reason };
    } catch {
      return { pointers: [], mode: "none", reason };
    }
  }

  async function route(input: SkillRouterInput): Promise<SkillRouterResult> {
    const message = input.message.trim();
    if (!message) return { pointers: [], mode: "none", reason: "empty-message" };
    const conversation = conversationKey(input.botId, input.threadId ?? input.botId);
    const turn = beginTurn(conversation);
    if (input.enabled === false) return fallback(input, "disabled", conversation, turn);

    try {
      const entries = await options.store.index(input.botId);
      if (!entries.length) return { pointers: [], mode: "none", reason: "no-skills" };
      const [vector] = await options.provider.embed([message]);
      const dimension = entries[0]!.embedding.length;
      if (!vector?.length || vector.length !== dimension || !vector.every(Number.isFinite)) {
        throw new Error("embedding provider returned an invalid query vector");
      }
      const scored = entries.map((entry) => ({ entry, score: cosineSimilarity(vector, entry.embedding) }));
      const scores = scored.map((candidate) => candidate.score);
      const mean = scores.reduce((sum, score) => sum + score, 0) / scores.length;
      const variance = scores.reduce((sum, score) => sum + (score - mean) ** 2, 0) / scores.length;
      const threshold = Math.max(mean + SIGMA_THRESHOLD * Math.sqrt(variance), ABSOLUTE_FLOOR);
      let candidates = scored
        .filter((candidate) => candidate.score >= threshold)
        .sort((left, right) => right.score - left.score || compareNames(left.entry.name, right.entry.name));
      if (shouldRerank(scores)) candidates = lexicalRerank(message, candidates);
      const excluded = suppressed(conversation, turn);
      const pointers = candidates
        .filter((candidate) => !excluded.has(candidate.entry.name))
        .slice(0, SELECTION_LIMIT)
        .map(({ entry, score }) => ({ name: entry.name, description: entry.description, score }));
      if (input.abandoned?.() !== true) markSuggested(conversation, turn, pointers);
      return { pointers, mode: "embedding" };
    } catch {
      return fallback(input, "provider-error", conversation, turn);
    }
  }

  return {
    route,
    resetThread(threadId) {
      if (threadId === undefined) {
        turns.clear();
        suggested.clear();
        return;
      }
      const suffix = `\u0000${threadId}`;
      for (const key of turns.keys()) if (key.endsWith(suffix)) turns.delete(key);
      for (const key of suggested.keys()) if (key.endsWith(suffix)) suggested.delete(key);
    },
  };
}

/** Rooms share one thread, so a bot's repeat suppression must not hide another bot's skills. */
function conversationKey(botId: string, threadId: string): string {
  return `${botId}\u0000${threadId}`;
}

function lexicalRerank(message: string, candidates: readonly ScoredEntry[]): ScoredEntry[] {
  const query = tokens(message);
  return candidates
    .map((candidate) => ({
      ...candidate,
      rerank: candidate.score + RERANK_LEXICAL_WEIGHT * lexicalOverlap(query, tokens(candidate.entry.text)),
    }))
    .sort((left, right) => (right.rerank ?? 0) - (left.rerank ?? 0) || compareNames(left.entry.name, right.entry.name));
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function lexicalOverlap(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
