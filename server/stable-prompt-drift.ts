import { createHash } from "node:crypto";
import { keyedStableSection, type PromptSection } from "./system-prompt.ts";

const THREADS_KEPT = 500;
const lastStable = new Map<string, Map<string, string>>();

/** Ids of the stable sections that differ from this thread's previous turn: added, removed or rewritten. Empty on a
 * thread's first turn. Only ids and digests are kept, never prompt text. */
export function stableSectionsChanged(threadId: string, sections: readonly PromptSection[]): string[] {
  const now = new Map(sections.filter((section) => keyedStableSection(section.id))
    .map((section) => [section.id, createHash("sha256").update(section.text).digest("hex")]));
  const before = lastStable.get(threadId);
  lastStable.delete(threadId);
  lastStable.set(threadId, now);
  for (const oldest of lastStable.keys()) { if (lastStable.size <= THREADS_KEPT) break; lastStable.delete(oldest); }
  if (!before) return [];
  return [...new Set([...before.keys(), ...now.keys()])].filter((id) => before.get(id) !== now.get(id));
}
