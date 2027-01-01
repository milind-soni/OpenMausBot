import { withVolatileNote } from "./drivers/prompt-split.ts";

/** What the engine is handed straight after it summarized a conversation: a compaction keeps only the system prompt whole, so the
 * changing half of the bot's instructions and a running routine's own instructions come back word for word, then the digests. */
export function afterCompactionContext(sent: { volatile?: string; routinePrompt?: string; digests: readonly string[] }): string {
  return [
    sent.volatile?.trim() ? withVolatileNote("", sent.volatile, true) : "",
    sent.routinePrompt?.trim() ? `<system-reminder>\nThe conversation was just summarized. These are this run's routine instructions as they were given, word for word:\n\n${sent.routinePrompt.trim()}\n</system-reminder>` : "",
    ...sent.digests,
  ].filter(Boolean).join("\n");
}
