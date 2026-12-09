// A routine run that asks the person something waits for them: its run limit bounds active work only, and an
// approval nobody answered ends the run with that reason. The engines' own prompts stay the only gates.
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { redactSecretsInText } from "./redact.ts";
import type { RoutineRun } from "./routines.ts";

type Opened = RuntimeEvent & { type: "request.opened" };
type Resolved = RuntimeEvent & { type: "request.resolved" };

interface RoutineAsk {
  requestId?: string;
  approval: boolean;
  /** "to use COMPOSIO_SEARCH_TOOLS", "to run “ls”", or the question asked. */
  subject: string;
}

/** The first outstanding request and any others; their overlapping wait is counted once. */
export interface RoutineRunAsk extends RoutineAsk {
  since: number;
  pending?: RoutineAsk[];
}

// ACP permission kinds and the drivers' generic names say nothing about which tool asked.
const GENERIC_TOOLS = new Set(["edit", "tool", "mcp", "other", "permissions", "read", "fetch", "search", "delete", "move", "think"]);
const SHELL_TOOLS = new Set(["shell", "bash", "execute"]);

const plain = (text: string, max: number) => {
  const line = redactSecretsInText(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

function approvalSubject(tool: string, summary: string): string {
  const named = tool.startsWith("mcp__") ? tool.split("__").slice(2).join("__") : tool;
  const what = plain(summary, 120) || named || "an action";
  if (SHELL_TOOLS.has(named.toLowerCase())) return `to run “${what}”`;
  return named && !GENERIC_TOOLS.has(named.toLowerCase()) ? `to use ${plain(named, 80)}` : `for “${what}”`;
}

export function openAsk(run: RoutineRun, event: Opened, now: number): RoutineRunAsk {
  const approval = event.requestType === "permission" && !event.questions?.length;
  const ask: RoutineAsk = {
    ...(event.requestId ? { requestId: event.requestId } : {}),
    approval,
    subject: approval ? approvalSubject(event.tool, event.summary) : plain(event.summary, 500),
  };
  const current = run.asked;
  if (!current) return run.asked = { ...ask, since: now };
  if (ask.requestId && [current, ...(current.pending ?? [])].some((pending) => pending.requestId === ask.requestId)) return current;
  return run.asked = { ...current, pending: [...(current.pending ?? []), ask] };
}

/** What the run's card and the Routines log show while it waits. */
export function waitingFor(ask: RoutineRunAsk): string | undefined {
  return ask.approval ? `Waiting for your approval ${ask.subject}` : ask.subject || undefined;
}

/** Ends the run's wait on the person. Returns why the run stops when an approval closed with nobody's answer. */
export function settleAsk(run: RoutineRun, event: Resolved | undefined, now: number): string | null {
  if (!run.asked) return null;
  const { since, pending, ...first } = run.asked;
  const asks = [first, ...(pending ?? [])];
  let index = event?.requestId ? asks.findIndex((ask) => ask.requestId === event.requestId) : 0;
  if (index < 0) index = asks.findIndex((ask) => !ask.requestId);
  if (index < 0) return null;
  const ask = asks[index]!;
  const unanswered = ask.approval && event?.source === "timeout" ? `Stopped: nobody answered the approval ${ask.subject}${event.heldReason ? ` (${event.heldReason})` : ""}` : null;
  if (event && !unanswered && asks.length > 1) {
    asks.splice(index, 1);
    const [next, ...rest] = asks;
    // Preserve the beginning of the shared wait even when its oldest request is answered first.
    run.asked = { ...next!, since, ...(rest.length ? { pending: rest } : {}) };
  } else {
    run.waitedMs = (run.waitedMs ?? 0) + Math.max(0, now - since);
    delete run.asked;
  }
  return unanswered;
}

/** Time the run has worked: waiting on the person never counts toward its limit. */
export function activeMs(run: Pick<RoutineRun, "startedAt" | "waitedMs" | "asked">, now: number): number {
  return now - (run.startedAt ?? now) - (run.waitedMs ?? 0) - (run.asked ? Math.max(0, now - run.asked.since) : 0);
}
