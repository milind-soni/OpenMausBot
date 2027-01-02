// Claude Code counts its own context window by category: the SDK's `getContextUsage` (2.1.325). With detail "summary" it
// answers from the last response's usage and local estimates and makes no token-count call.
import type { ContextBreakdown } from "../../shared/context-breakdown.ts";

const tokens = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

/** Rows marked deferred are tool schemas kept out of the window, so they are left out. */
export function claudeContextBreakdown(response: any): ContextBreakdown | null {
  const used = tokens(response?.totalTokens);
  const window = tokens(response?.maxTokens);
  if (used === null || !window || !Array.isArray(response.categories)) return null;
  const categories: ContextBreakdown["categories"] = [];
  for (const row of response.categories) {
    const count = tokens(row?.tokens);
    if (row?.kind === "deferred" || row?.isDeferred === true) continue;
    if (typeof row?.id !== "string" || count === null || (row.kind !== "used" && row.kind !== "buffer" && row.kind !== "free")) return null;
    categories.push({ id: row.id, kind: row.kind, tokens: count });
  }
  if (!categories.length) return null;
  const parts = response.messageBreakdown;
  const messages = parts && typeof parts === "object" ? {
    toolCalls: tokens(parts.toolCallTokens), toolResults: tokens(parts.toolResultTokens), attachments: tokens(parts.attachmentTokens),
    assistant: tokens(parts.assistantMessageTokens), user: tokens(parts.userMessageTokens),
  } : null;
  const autoCompactAt = tokens(response.autoCompactThreshold);
  return {
    tokens: used, window, categories,
    ...(messages && Object.values(messages).every((value) => value !== null) ? { messages: messages as ContextBreakdown["messages"] } : {}),
    ...(typeof response.isAutoCompactEnabled === "boolean" ? { autoCompact: response.isAutoCompactEnabled } : {}),
    ...(response.isAutoCompactEnabled === true && autoCompactAt ? { autoCompactAt } : {}),
  };
}

type LiveSession = { lastTurnModel?: string; closing: boolean; child: { exitCode: number | null }; query: { getContextUsage(opts?: { detail?: "summary" | "full" }): Promise<unknown> } };

/** A session that is closing or whose CLI exited has nobody left to ask; a CLI that does not know the request, or a
 * `signal` that gives up waiting, reads as no answer. */
export async function liveContextBreakdown(session: LiveSession | undefined, signal?: AbortSignal, model?: string): Promise<ContextBreakdown | null> {
  if (!session || session.closing || session.child.exitCode !== null || signal?.aborted) return null;
  if (model !== undefined && session.lastTurnModel !== model) return null;
  const answer = session.query.getContextUsage({ detail: "summary" }).then(claudeContextBreakdown, () => null);
  if (!signal) return answer;
  return Promise.race([answer, new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }))]);
}
