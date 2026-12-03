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
}

/** The person's lending key when this turn is an eligible routine run's, else null. */
export function routineLentPerson(facts: RoutineLendFacts): string | null {
  const { own, request } = facts;
  if (!own || !request || request.stopped) return null;
  if (request.generation !== facts.generation || !request.generations.has(facts.generation)) return null;
  if (!request.automationRunId) return null;
  const run = facts.runs.find((candidate) => candidate.id === request.automationRunId);
  if (!run || run.threadId !== facts.threadId || (run.status !== "running" && run.status !== "waiting")) return null;
  // Security: a room goal is a team's, and an outside event is nobody's; neither may lend one person's computer. A run that
  // continues an earlier conversation carries more than the person's own instructions, so it never lends either.
  if (run.target !== "bot" || run.webhookId !== undefined || run.useLentComputer !== true || run.sameConversation) return null;
  const routine = facts.routines.find((candidate) => candidate.id === run.routineId);
  // Security: a routine a chat card proposed keeps its source thread, and one nobody recorded as theirs is not proof.
  if (!routine || routine.target !== "bot" || routine.sourceThreadId !== undefined) return null;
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
): string | null {
  if (!own || !manager || !request?.automationRunId || request.stopped) return null;
  return routineLentPerson({
    own, request, threadId, generation,
    runs: manager.listRuns(), routines: manager.listRoutines(), authored,
    packaged: (routineId) => manager.packageStamps().some((stamp) => stamp.routineId === routineId),
  });
}

export const ROUTINE_LEND_OWNER_ONLY = "Only the person who owns this server can let a routine use their lent computer.";
export const ROUTINE_LEND_NOT_HERE = "A routine can use a lent computer only on your own server, where you are the only person who signs in.";

/** Security: the opt-in is the owner's to give. `owner`: the request is the one person's own on their own server.
 * `offered`: this server can lend a routine a computer at all. Turning it off, or keeping it on, needs no more. */
export function routineLendRefusal(body: unknown, existing: { useLentComputer?: true } | undefined, owner: boolean, offered: boolean): { status: number; error: string } | null {
  if (!body || typeof body !== "object" || (body as { useLentComputer?: unknown }).useLentComputer !== true) return null;
  if (!owner) return { status: 403, error: ROUTINE_LEND_OWNER_ONLY };
  return existing?.useLentComputer === true || offered ? null : { status: 409, error: ROUTINE_LEND_NOT_HERE };
}
