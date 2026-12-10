// A routine may use the computer the one person lends their own server. The routine that person saved, with the opt-in
// they checked, is the proof in place of a message they typed. A run carries that opt-in as it stood when it was queued,
// so unchecking the box or turning the routine off stops the runs after it, and every condition here fails closed.
import { OWN_SERVER_LENDER, type OwnServer } from "./person-key.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** The turn's own request record, limited to what can lend a computer. */
export interface RoutineLendRequest {
  generation: string;
  generations: ReadonlySet<string>;
  stopped?: boolean;
  automationRunId?: string;
}

export interface RoutineLendFacts {
  /** The server's one-person check, read now: null on any server someone else can sign in to. */
  own: OwnServer;
  threadId: string;
  generation: string;
  request: RoutineLendRequest | undefined;
  runs: readonly RoutineRun[];
  routines: readonly Routine[];
  /** The person's own record of the routine they wrote; false for one a bot proposed in a chat or a package brought, and
   * for one edited by anything else since. */
  authored: (routine: Routine) => boolean;
  /** An installed package brought this routine: its instructions are not the person's own. */
  packaged: (routineId: string) => boolean;
  /** Someone else can sign in with a guest link now (chat and approvals only). */
  guests?: boolean;
}

/** The person's lending key when this turn is an eligible routine run's, else null. */
export function routineLentPerson(facts: RoutineLendFacts): string | null {
  const { own, request } = facts;
  if (!own || !request || request.stopped) return null;
  if (request.generation !== facts.generation || !request.generations.has(facts.generation)) return null;
  if (!request.automationRunId) return null;
  const run = facts.runs.find((candidate) => candidate.id === request.automationRunId);
  if (!run || run.threadId !== facts.threadId || (run.status !== "running" && run.status !== "waiting")) return null;
  // A wait's follow-up set by a turn that could lend (waits.ts lends), reporting in the chat it was set in. Security: it
  // joins that chat, so while a guest can sign in and write there it lends nothing, read at wake as well as when set.
  if (run.eventSource === "wait") {
    return run.waitLends === true && facts.guests !== true && run.target === "bot" && run.webhookId === `wait:${run.deliveryId}` && run.resultsThreadId === run.threadId
      && !run.sameConversation ? OWN_SERVER_LENDER : null;
  }
  // Security: a room goal is a team's, and an outside event is nobody's; neither may lend one person's computer. A run that
  // continues an earlier conversation carries more than the person's own instructions, so it never lends either.
  if (run.target !== "bot" || run.webhookId !== undefined || run.eventSource !== undefined || run.useLentComputer !== true || run.sameConversation) return null;
  const routine = facts.routines.find((candidate) => candidate.id === run.routineId);
  // Security: a routine a chat card proposed keeps its source thread, and one nobody recorded as theirs is not proof.
  if (!routine || routine.target !== "bot" || routine.sourceThreadId !== undefined || routine.schedule.type === "limit_reset") return null;
  // Security: the run must execute the text and bot the person's record covers; an edit after it was queued leaves the
  // copy stale, and the ownership record only speaks for the routine as it stands now.
  if (run.prompt !== routine.prompt || run.botId !== routine.botId) return null;
  if (facts.packaged(run.routineId) || !facts.authored(routine)) return null;
  return OWN_SERVER_LENDER;
}

/** The same, from the manager the server holds: nothing is listed until a routine turn on an own server asks. */
export function routineLentPersonFrom(
  own: OwnServer,
  request: RoutineLendRequest | undefined,
  threadId: string,
  generation: string,
  manager: { listRuns(): RoutineRun[]; listRoutines(): Routine[]; packageStamps(): Array<{ routineId: string }> } | null,
  authored: (routine: Routine) => boolean,
  guests: () => boolean = () => false,
): string | null {
  if (!own || !manager || !request?.automationRunId || request.stopped) return null;
  return routineLentPerson({
    own, request, threadId, generation,
    runs: manager.listRuns(), routines: manager.listRoutines(), authored,
    packaged: (routineId) => manager.packageStamps().some((stamp) => stamp.routineId === routineId),
    guests: guests(),
  });
}

export const ROUTINE_LEND_OWNER_ONLY = "Only the person who owns this server can let a routine use their lent computer.";
export const ROUTINE_LEND_NOT_HERE = "A routine can use a lent computer only on your own server, where you are the only person who signs in and a computer is lent to it.";
export const ROUTINE_LEND_OWNER_EDITS = "Only the person who owns this server can change a routine that may use their lent computer. Turn that off first.";

/** Security: the opt-in is the owner's to give, and only the owner's edit keeps it. `owner`: the request is the one
 * person's own on their own server (a session, never a loopback caller, which on a self-hosted server can be a bot's
 * shell). `offered`: this server can lend a routine a computer now. Anyone may turn it off, or pause or resume it. */
export function routineLendRefusal(body: unknown, existing: { useLentComputer?: true } | undefined, owner: boolean, offered: boolean): { status: number; error: string } | null {
  const fields = body && typeof body === "object" ? body as { useLentComputer?: unknown } : {};
  if (owner) return fields.useLentComputer === true && existing?.useLentComputer !== true && !offered ? { status: 409, error: ROUTINE_LEND_NOT_HERE } : null;
  if (fields.useLentComputer === true) return { status: 403, error: ROUTINE_LEND_OWNER_ONLY };
  // Anyone else's edit would have its words count as the owner's at the next run.
  const switchOnly = Object.keys(fields).every((key) => key === "enabled");
  return existing?.useLentComputer === true && fields.useLentComputer !== false && !switchOnly ? { status: 403, error: ROUTINE_LEND_OWNER_EDITS } : null;
}
