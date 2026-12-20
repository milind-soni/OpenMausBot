// Rewrites Antigravity's `Run update_steps` tool calls into ACP `plan` updates while suppressing
// their id-only follow-up updates and ignoring forwarded child-conversation tool calls.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityProtocol.ts:850-945
//     (step mapping, forwarded child toolCallId detection, and update_steps -> plan translation).
import { acpPlanLinesEnabled } from "./acp/session-reports.ts";

export interface AntigravityPlanEntry {
  content: string;
  priority: "medium";
  status: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `agy acp` forwards concurrent child subagent tool calls onto the root session with
 * `toolCallId = "<childConversationId>:<toolCallId>"`. Returns the child conversation ID when
 * the prefix is a conversation UUID (distinct from `sessionId` when given) followed by a non-empty call ID. */
export function antigravityChildToolSessionId(toolCallId: unknown, sessionId?: string): string | undefined {
  if (typeof toolCallId !== "string") return undefined;
  const separator = toolCallId.indexOf(":");
  if (separator <= 0) return undefined;
  const suffix = toolCallId.slice(separator + 1);
  if (suffix.trim().length === 0) return undefined;
  const prefix = toolCallId.slice(0, separator);
  if (!UUID_PATTERN.test(prefix)) return undefined;
  if (sessionId && prefix.toLowerCase() === sessionId.trim().toLowerCase()) return undefined;
  return prefix;
}

/** Extracts ACP `plan` entries from an Antigravity `update_steps` tool call's `rawInput`. */
export function antigravityUpdateSteps(rawInput: unknown): AntigravityPlanEntry[] | undefined {
  if (!isRecord(rawInput) || !Array.isArray(rawInput.steps)) return undefined;
  return rawInput.steps.flatMap((step) =>
    isRecord(step) && typeof step.title === "string"
      ? [{
          content: step.title,
          priority: "medium" as const,
          status: step.status === "done"
            ? "completed"
            : typeof step.status === "string"
              ? step.status
              : "pending",
        }]
      : [],
  );
}

/** `agy` reports its `update_steps` checklist only as tool calls, never as ACP `plan` updates.
 * Each matching root call carrying `rawInput.steps` becomes a `plan` update; its id-only follow-up
 * frames are dropped. When plan lines are off, raw `Run update_steps` tool calls pass through so
 * checklist progress is never silently hidden. */
export function createAntigravityUpdateStepsFilter(
  plansEnabled: () => boolean = () => acpPlanLinesEnabled(),
): (update: Record<string, any>, sessionId?: string) => Record<string, any> | null {
  const calls = new Set<string>();
  return (update, sessionId) => {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return update;
    }
    if (antigravityChildToolSessionId(update.toolCallId, sessionId) !== undefined) {
      return update;
    }
    const callId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : null;
    const key = callId ? `${sessionId ?? ""}\u0000${callId}` : null;
    const tracked = key !== null && calls.has(key);
    if (!tracked && !plansEnabled()) return update;

    const matchesHeader = update.title === "Run update_steps"
      && (update.kind === undefined || update.kind === null || update.kind === "other");
    if (matchesHeader && key !== null) calls.add(key);

    const active = (key !== null && calls.has(key)) || matchesHeader;
    if (!active) return update;
    if (key !== null && (update.status === "completed" || update.status === "failed")) calls.delete(key);

    const entries = antigravityUpdateSteps(update.rawInput);
    return entries === undefined ? null : { sessionUpdate: "plan", entries };
  };
}
