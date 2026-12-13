import { failedTurnCause } from "../shared/failed-turn.ts";

type PathMessage = {
  id: string;
  role: string;
  kind?: string;
  turnSucceeded?: boolean;
  tool?: { name?: string; ok?: boolean; partial?: boolean; unsent?: true };
};

/** Retry of a turn that never reached the model: keep the live engine session instead of rewinding. */
export function retryPreservesLiveSession(path: readonly PathMessage[], sourceId: string): boolean {
  const idx = path.findIndex((message) => message.id === sourceId);
  if (idx < 0) return false;
  const after = path.slice(idx + 1);
  if (after.length === 0) return false;
  let sawUnsentFailure = false;
  for (const message of after) {
    if (message.role !== "bot") return false;
    if (message.kind === "digest") {
      if (message.turnSucceeded) return false;
      continue;
    }
    if (message.kind !== "activity" || !message.tool) return false;
    const name = message.tool.name ?? "";
    if (name.startsWith("retrying") || name.startsWith("notice:")) continue;
    const cause = failedTurnCause(name);
    if (!cause || message.tool.partial === true || message.tool.ok !== false || message.tool.unsent !== true) return false;
    sawUnsentFailure = true;
  }
  return sawUnsentFailure;
}
