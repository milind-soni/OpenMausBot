// A routine run that asks the person something waits for them: its run limit bounds active work only, and an
// approval or a card nobody answered ends the run with that reason. The engines' own prompts stay the only gates.
import { ROUTINE_HANDOFF_WAIT, ROUTINE_PERSON_WAIT } from "../shared/routines.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { redactSecretsInText } from "./redact.ts";
import { supersededBy } from "./routine-execution.ts";
import { laneBusy } from "./routine-lanes.ts";
import { codedLine } from "./routine-lines.ts";
import type { Routine, RoutineManagerOptions, RoutineRun } from "./routines.ts";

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

/** What a run whose turn ended still waits on, as its `attention` says it: a card its bot left for the person, else work
 * it handed to teammates. Null when nothing of it is open. */
export function openWork(threadId: string | undefined, options: Pick<RoutineManagerOptions, "hasPendingDelegations" | "waitsOnPerson">): string | null {
  if (threadId === undefined || options.hasPendingDelegations?.(threadId) !== true) return null;
  return options.waitsOnPerson?.(threadId) === true ? ROUTINE_PERSON_WAIT : ROUTINE_HANDOFF_WAIT;
}
export const waitsOnOpenWork = (run: Pick<RoutineRun, "status" | "attention">): boolean =>
  run.status === "waiting" && (run.attention === ROUTINE_PERSON_WAIT || run.attention === ROUTINE_HANDOFF_WAIT);

type OnPerson = Pick<RoutineRun, "asked" | "attention" | "waitingSince">;
/** Since when the run waits on the person: for an approval or an answer, or with a card. */
export const onPersonSince = (run: OnPerson): number | undefined => run.asked?.since ?? (run.attention === ROUTINE_PERSON_WAIT ? run.waitingSince : undefined);

/** A wait with a card is over: its time is the person's, not the run's. */
export function endCardWait(run: RoutineRun, now: number): void {
  if (run.attention !== ROUTINE_PERSON_WAIT || run.waitingSince === undefined) return;
  run.waitedMs = (run.waitedMs ?? 0) + Math.max(0, now - run.waitingSince);
  delete run.waitingSince;
}

/** Timed from when it began, so a later occurrence can tell a wait that went unanswered. */
export function beginWait(run: RoutineRun, attention: string | undefined, now: number): void {
  const withCard = attention === ROUTINE_PERSON_WAIT;
  if (withCard !== (run.attention === ROUTINE_PERSON_WAIT)) {
    endCardWait(run, now);
    delete run.waitingSince;
  }
  if (run.status !== "waiting" || run.waitingSince === undefined) run.waitingSince = now;
  Object.assign(run, { status: "waiting", attention } satisfies Partial<RoutineRun>);
}

/** The runs whose card is over and in whose chat nothing works any more: the person answered it in words, say. */
export const endedWaits = (runs: readonly RoutineRun[], options: Pick<RoutineManagerOptions, "hasPendingDelegations" | "waitsOnPerson" | "turnLive">): RoutineRun[] =>
  runs.filter((run) => run.target === "bot" && run.status === "waiting" && run.attention === ROUTINE_PERSON_WAIT && openWork(run.threadId, options) === null && options.turnLive?.({ ...run }) === false);

type Live = Pick<RoutineManagerOptions, "handedOffWorkLive" | "waitsOnPerson" | "personTurn">;
function unanswered(run: RoutineRun, now: number, live: Live): boolean {
  const { threadId } = run;
  if (run.attention !== ROUTINE_PERSON_WAIT || !supersededBy(now, run, live.handedOffWorkLive)) return false;
  return threadId === undefined || (live.waitsOnPerson?.(threadId) !== false && live.personTurn?.(threadId) !== true);
}
/** The runs that hold back what a routine's checks find: one whose card nobody answered for a notice window does not. */
export const holdingRuns = (runs: readonly RoutineRun[], now: number, live: Live): RoutineRun[] => runs.filter((run) => !unanswered(run, now, live));

function keepsBack(run: RoutineRun, next: RoutineRun, routines: readonly Routine[]): boolean {
  if (next.status !== "queued") return false;
  if (next.event && next.checkKey === undefined) return next.routineId === run.routineId;
  return (next.checkKey !== undefined || next.triggerSource === "webhook") && laneBusy(next, routines.find((routine) => routine.id === next.routineId), [run], undefined, () => false);
}

export const UNANSWERED = codedLine("error", "routines.server.unanswered");
/** The runs to end because nobody answered their card, each keeping back work that a check, an event or a webhook brought.
 * A run on a plain schedule gives way to its next occurrence instead (`supersededBy`). */
export const unansweredRuns = (runs: readonly RoutineRun[], routines: readonly Routine[], now: number, live: Live): RoutineRun[] =>
  runs.filter((run) => unanswered(run, now, live) && runs.some((next) => keepsBack(run, next, routines)));

/** Time the run has worked: waiting on the person never counts toward its limit. */
export function activeMs(run: Pick<RoutineRun, "startedAt" | "waitedMs"> & OnPerson, now: number): number {
  return now - (run.startedAt ?? now) - (run.waitedMs ?? 0) - Math.max(0, now - (onPersonSince(run) ?? now));
}
