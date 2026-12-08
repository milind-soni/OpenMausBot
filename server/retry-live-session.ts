import { failedTurnCause } from "../shared/failed-turn.ts";

type PathMessage = {
  id: string;
  role: string;
  kind?: string;
  tool?: { name?: string; ok?: boolean; partial?: boolean };
};

/** Retry of a turn that never reached the model: keep the live engine session instead of rewinding. */
export function retryPreservesLiveSession(path: readonly PathMessage[], sourceId: string): boolean {
  const idx = path.findIndex((message) => message.id === sourceId);
  if (idx < 0) return false;
  const after = path.slice(idx + 1);
  if (after.length === 0) return false;
  let sawFailure = false;
  for (const message of after) {
    if (message.role !== "bot" || message.kind !== "activity" || !message.tool) return false;
    const name = message.tool.name ?? "";
    if (name.startsWith("retrying")) continue;
    const cause = failedTurnCause(name);
    if (!cause || message.tool.partial === true || message.tool.ok !== false) return false;
    sawFailure = true;
  }
  return sawFailure;
}
