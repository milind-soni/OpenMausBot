import type { HostTurnResult } from "../coordinator.ts";

export const ENGINE_RECOVERY = "The engine exited before any work was recorded. Continue the same assignment once, checking saved state first.";

export function cleanExit(result: HostTurnResult): boolean {
  const evidence = result.evidence;
  return !result.ok && result.stalled === true && result.cleanEngineExit === true &&
    evidence?.toolCalls === 0 && !evidence.commands && !evidence.filesChanged?.length && !evidence.outward?.length;
}
