import { failedTurnCause } from "../../shared/failed-turn.ts";

/** Why turns among these chat lines failed, each reason once. A failed turn adds lines to its chat as an answered one does:
 * an activity that carries the cause, in a bot's chat and in a group chat, and in a bot's chat the digest's error too. */
export function failedTurns(lines: readonly object[]): string[] {
  const causes = lines.flatMap((line) => {
    const { kind, tool, digest } = line as { kind?: string; tool?: { name: string }; digest?: { error?: string } };
    return [kind === "activity" && tool ? failedTurnCause(tool.name) : undefined, digest?.error].filter((cause) => cause != null);
  });
  return [...new Set(causes)];
}
