// Rewrites Antigravity's `Run update_steps` tool calls into ACP `plan` updates while suppressing
// their id-only follow-up updates and ignoring forwarded child-conversation tool calls.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityProtocol.ts:850-945
//     (step mapping, forwarded child toolCallId detection, and update_steps -> plan translation).
import { acpPlanLinesEnabled, planLine } from "./acp/session-reports.ts";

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

const MAX_TRACKED_CALLS = 256;

interface TrackedChecklistCall {
  mode: "plan" | "raw";
  projected: boolean;
  header: Record<string, any>;
}

function mergeCallUpdate(base: Record<string, any>, update: Record<string, any>): Record<string, any> {
  const merged: Record<string, any> = { ...base };
  for (const [field, value] of Object.entries(update)) {
    if (value !== undefined && value !== null) merged[field] = value;
  }
  return merged;
}

function rememberCall(calls: Map<string, TrackedChecklistCall>, key: string, entry: TrackedChecklistCall): void {
  calls.delete(key);
  calls.set(key, entry);
  if (calls.size > MAX_TRACKED_CALLS) calls.delete(calls.keys().next().value!);
}

/** `agy` reports its `update_steps` checklist only as tool calls, never as ACP `plan` updates.
 * Each matching root call carrying `rawInput.steps` becomes a `plan` update; its id-only follow-up
 * frames are dropped. Failed calls and calls active when plan lines are disabled keep a complete
 * raw tool lifecycle so failures and checklist progress are never silently hidden. */
export function createAntigravityUpdateStepsFilter(
  plansEnabled: () => boolean = () => acpPlanLinesEnabled(),
): (update: Record<string, any>, sessionId?: string) => Record<string, any> | null {
  const calls = new Map<string, TrackedChecklistCall>();
  return (update, sessionId) => {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return update;
    }
    if (antigravityChildToolSessionId(update.toolCallId, sessionId) !== undefined) {
      return update;
    }
    const callId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : null;
    const key = callId ? `${sessionId ?? ""}\u0000${callId}` : null;
    const prior = key !== null ? calls.get(key) : undefined;
    const terminal = update.status === "completed" || update.status === "failed";

    if (prior?.mode === "raw") {
      if (terminal && key !== null) calls.delete(key);
      return update;
    }

    if (prior) {
      const merged = mergeCallUpdate(prior.header, update);
      if (update.status === "failed") {
        calls.delete(key!);
        return { ...merged, sessionUpdate: "tool_call" };
      }
      if (!plansEnabled()) {
        if (terminal) calls.delete(key!);
        else rememberCall(calls, key!, { mode: "raw", projected: false, header: merged });
        return { ...merged, sessionUpdate: terminal ? "tool_call_update" : "tool_call" };
      }
      const rawEntries = antigravityUpdateSteps(update.rawInput);
      const entries = rawEntries && planLine(rawEntries) !== null ? rawEntries : undefined;
      if (entries !== undefined) {
        if (terminal) calls.delete(key!);
        else rememberCall(calls, key!, { mode: "plan", projected: true, header: merged });
        return { sessionUpdate: "plan", entries };
      }
      if (!prior.projected && terminal) {
        calls.delete(key!);
        return { ...merged, sessionUpdate: "tool_call_update" };
      }
      if (terminal) calls.delete(key!);
      else rememberCall(calls, key!, { mode: "plan", projected: prior.projected, header: merged });
      return null;
    }

    const matchesHeader = update.title === "Run update_steps"
      && (update.kind === undefined || update.kind === null || update.kind === "other");
    if (!matchesHeader) return update;

    if (!plansEnabled() || update.status === "failed") {
      if (!terminal && key !== null) rememberCall(calls, key, { mode: "raw", projected: false, header: { ...update } });
      return update;
    }

    const rawEntries = antigravityUpdateSteps(update.rawInput);
    const entries = rawEntries && planLine(rawEntries) !== null ? rawEntries : undefined;
    if (entries === undefined && (terminal || key === null)) return update;
    if (!terminal && key !== null) rememberCall(calls, key, { mode: "plan", projected: entries !== undefined, header: { ...update } });
    return entries === undefined ? null : { sessionUpdate: "plan", entries };
  };
}
