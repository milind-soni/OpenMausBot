import type { Coordinator } from "./coordinator.ts";
import { TERMINAL, type Assignment } from "./runtime/types.ts";

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const LIMIT = 5;
const PREVIEW_MAX = 240;

function resultPreview(result: string): string | undefined {
  const text = result.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  return text.length <= PREVIEW_MAX ? text : `${text.slice(0, PREVIEW_MAX - 1)}…`;
}

export function recentlySettledFor(
  coordinator: Pick<Coordinator, "requestedFrom">,
  threadId: string,
  botId: string,
  botName: (botId: string) => string | undefined,
  readable: (assignment: Assignment) => boolean,
  now = Date.now(),
) {
  return coordinator.requestedFrom(threadId, now - WINDOW_MS)
    .filter((assignment) => assignment.parentId !== undefined && assignment.requester.botId === botId
      && assignment.requester.threadId === threadId && assignment.finishedAt !== undefined
      && assignment.finishedAt >= now - WINDOW_MS && TERMINAL.includes(assignment.status) && readable(assignment))
    .sort((a, b) => b.finishedAt! - a.finishedAt! || a.id.localeCompare(b.id))
    .slice(0, LIMIT)
    .map((assignment) => {
      const preview = resultPreview(assignment.result);
      return {
        id: assignment.id,
        botId: assignment.assignee.botId,
        botName: botName(assignment.assignee.botId) ?? assignment.assignee.botId,
        status: assignment.status,
        finishedAt: assignment.finishedAt!,
        ...(assignment.outcome !== undefined ? { outcome: assignment.outcome } : {}),
        ...(preview !== undefined ? { resultPreview: preview } : {}),
      };
    });
}
