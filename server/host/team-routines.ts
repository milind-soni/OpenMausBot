// A Team Cloud's routines and the audience rule (docs/team-cloud.md "Routines"): the person whose private chat a routine
// lives in (routine-home.ts), whether a bot's turn may know of it, who its runs and results chats are opened as (its
// person's for a private one, the team's for one of a shared place, whoever made it), what a person may point it at,
// and what happens to a leaver's routines (team-member-left.ts). Off a team every answer here is the plain one.
import { basename } from "node:path";

import { RESULTS_JUST_ME } from "../../shared/routines.ts";
import { isOwnResultsChat } from "../automation-destinations.ts";
import type { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { routineHome, type RoutineHomeDeps, type RoutinePlace } from "../routine-home.ts";
import { routineBots } from "../routine-lanes.ts";
import { heldRoutineOf } from "../routine-list.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import type { TaskRecord } from "../store.ts";
import { isClosedKey } from "../thread-starters.ts";
import { NO_SUCH_TRIGGER } from "../trigger-tools.ts";
import type { TeamMemberLeftDeps } from "./team-member-left.ts";

export interface TeamRoutinesDeps extends RoutineHomeDeps {
  team: boolean;
  /** index.ts's routines, made after this host. */
  routines(): Pick<RoutineManager, "listRoutines" | "schedulerState" | "update" | "removeForBot"> | null;
  authors: Pick<ReturnType<typeof createCloudRoutineAuthors>, "forget" | "wrote" | "writer" | "remove" | "persist"> | null;
  /** Runs `work` with `writer` as whoever opens the chats it makes (index.ts's withRoutineWriter). */
  withWriter<T>(writer: string, work: () => T): T;
  tasks(botId: string): ReadonlyArray<Pick<TaskRecord, "threadId" | "title" | "askedAt" | "routineRunId">>;
  /** A new conversation with the bot, opened by (private to) this person. */
  openChat(botId: string, title: string, person: string): string | undefined;
  /** The bots of a group chat. */
  roomBots?(groupId: string): readonly string[] | undefined;
  /** Whose work a webhook is, and what its calls reach (webhooks.ts). */
  webhook?(id: string): { maker: string | null; botId: string; groupId?: string } | undefined;
  /** Off a team: why this session may not point a routine's results at this conversation (a Cloud home's rule). */
  threadRefusal(auth: RequestAuth, threadId: string): string | null;
}

export function createTeamRoutines(deps: TeamRoutinesDeps) {
  /** The person whose private chat a routine lives in on a Team Cloud; null anywhere else. */
  const home = (routine: RoutinePlace): string | null => (deps.team ? routineHome(routine, deps) : null);
  /** A turn's bot tools reach a private routine only in its person's own conversations. */
  const inTurn = (routine: RoutinePlace, threadId: string): boolean => {
    const person = home(routine);
    return person === null || person === deps.privateTo(threadId);
  };
  /** The person whose work a routine is: whoever last wrote it, else the one whose private chat it lives in. Null for one
   * outside work wrote, and for a shared one nobody is recorded for. */
  const author = (id: string): string | null => {
    const writer = deps.authors?.writer(id);
    if (!deps.team || writer === CLOUD_OUTSIDE_KEY) return null;
    if (writer && writer !== CLOUD_NOBODY_KEY) return writer;
    const routine = heldRoutineOf(deps.routines(), id);
    return routine ? home(routine) : null;
  };
  const closedToAll = (threadId: string): boolean => isClosedKey(deps.privateTo(threadId) ?? undefined);
  const botsOf = (routine: Routine): readonly string[] => (routine.groupId ? deps.roomBots?.(routine.groupId) : undefined) ?? routineBots(routine);
  /** Handed over in memory only: nothing runs for who left, and the next request to finish the leave saves it. */
  const unsaved = new Map<string, string>();
  const handToNobody = (id: string, left: string): void => {
    const again = unsaved.has(id);
    unsaved.set(id, left);
    try { deps.authors?.wrote(id, CLOUD_NOBODY_KEY); } finally { deps.authors?.forget(id); }
    if (again) deps.authors?.persist();
    unsaved.delete(id);
    const routine = heldRoutineOf(deps.routines(), id);
    if (routine?.resultsThreadId && deps.privateTo(routine.resultsThreadId) === left) deps.withWriter(CLOUD_NOBODY_KEY, () => deps.routines()!.update(id, { resultsThreadId: null }));
  };
  const writtenBy = (id: string): string | undefined => {
    const writer = deps.authors?.writer(id);
    return writer === CLOUD_NOBODY_KEY ? unsaved.get(id) ?? writer : writer;
  };
  const field = (body: unknown, key: "botId" | "resultsThreadId" | "name" | "target"): unknown => (body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined);
  return {
    home,
    inTurn,
    author,
    /** Whether nobody can read this conversation any more (conversation-owners.ts). */
    closedToAll,
    /** Whether the routine lives in a conversation closed to everyone, where nobody could read what it does. */
    homeClosed(id: string): boolean {
      const routine = heldRoutineOf(deps.routines(), id);
      return routine !== undefined && isClosedKey(home(routine) ?? undefined);
    },
    /** Whether the routine lives in, or reports into, a conversation closed to everyone. */
    usesClosed(id: string): boolean {
      const routine = heldRoutineOf(deps.routines(), id);
      return [routine?.sourceThreadId, routine?.resultsThreadId].some((threadId) => threadId !== undefined && closedToAll(threadId));
    },
    /** The routines a template may carry. Security invariant: never one that is someone's alone, not even for that person:
     * a template is made for others, and its folder is one everybody with the bot can have it read. */
    forTemplates: (): Routine[] => (deps.routines()?.listRoutines() ?? []).filter((routine) => home(routine) === null),
    /** Whose work a routine or a webhook is, and every bot it reaches: all those of the group chat it is for. */
    work(id: string): { author: string | null; botIds: readonly string[] } | undefined {
      const routine = heldRoutineOf(deps.routines(), id);
      if (routine) return { author: author(id), botIds: botsOf(routine) };
      const webhook = deps.webhook?.(id);
      return webhook && { author: webhook.maker, botIds: [webhook.botId, ...((webhook.groupId ? deps.roomBots?.(webhook.groupId) : undefined) ?? [])] };
    },
    /** On a team, who a routine's chats are opened as: its person for a private one; the team (nobody, or outside work)
     * for one of a shared place, whoever made it, so everyone who reads that place reads its runs. Null off a team. */
    opener(routine: RoutinePlace & { id: string }): string | null {
      if (!deps.team) return null;
      return home(routine) ?? (deps.authors?.writer(routine.id) === CLOUD_OUTSIDE_KEY ? CLOUD_OUTSIDE_KEY : CLOUD_NOBODY_KEY);
    },
    /** A routine's results follow where it lives: one reporting into a chat whose audience is not its own (a private
     * routine's into a shared chat, or a shared one's into the chat it once opened privately for its writer) gets a new
     * results chat of its own audience at its next run. */
    reportsElsewhere(routine: Routine): boolean {
      return deps.team && Boolean(routine.resultsThreadId) && deps.privateTo(routine.resultsThreadId!) !== home(routine);
    },
    /** Why this routine body is refused: on a team, another person's own MausBot is no bot of theirs (any chat they read
     * may take its results; the visibility gate refuses another person's); off a team, the Cloud's rule for results. */
    bodyRefusal(auth: RequestAuth, body: unknown): { status: number; error: string } | null {
      const botId = field(body, "botId"), results = field(body, "resultsThreadId");
      if (!deps.team) {
        const refused = typeof results === "string" ? deps.threadRefusal(auth, results) : null;
        return refused ? { status: 403, error: refused } : null;
      }
      const own = typeof botId === "string" ? deps.ownBot?.(botId) : null;
      return own && (auth.kind !== "session" || own !== personKey(auth.session)) ? { status: 404, error: "no such bot" } : null;
    },
    /** "Just me" made concrete: the person's own private chat with the bot, else a new one named for the routine.
     * Security invariant: a new routine for a bot that names no audience is its writer's alone, as a new conversation
     * is; only the person's own choice (the shared chat, or an older app's null) makes one the team's. */
    justMe<T>(auth: RequestAuth, body: T, routineId?: string): T {
      if (!deps.team || auth.kind !== "session") return body;
      const person = personKey(auth.session), named = field(body, "botId");
      const unsaid = !routineId && field(body, "resultsThreadId") === undefined && typeof named === "string" &&
        (field(body, "target") ?? "bot") === "bot" && deps.ownBot?.(named) !== person;
      if (field(body, "resultsThreadId") !== RESULTS_JUST_ME && !unsaid) return body;
      const existing = routineId ? heldRoutineOf(deps.routines(), routineId) : undefined;
      const botId = typeof field(body, "botId") === "string" ? field(body, "botId") as string : existing?.botId;
      if (!botId) return body;
      const name = typeof field(body, "name") === "string" ? field(body, "name") as string : existing?.name ?? "Routine";
      const mine = deps.tasks(botId).find((task) => !task.routineRunId && deps.privateTo(task.threadId) === person && !isOwnResultsChat(name, task));
      const threadId = mine?.threadId ?? deps.openChat(botId, name, person);
      return { ...body, resultsThreadId: threadId ?? RESULTS_JUST_ME };
    },
    /** Why a bot's change to a trigger by id is refused in this conversation: one that lives in someone else's private chat. */
    hiddenTrigger(request: { kind: string; proposal?: { routineId?: string } }, threadId: string): string | null {
      const id = request.kind === "schedule" ? request.proposal?.routineId : undefined;
      const named = id ? heldRoutineOf(deps.routines(), id) : undefined;
      return named && !inTurn(named, threadId) ? NO_SUCH_TRIGGER : null;
    },
    /** The leave clean-up's part in routines. */
    leaving: {
      routines: () => {
        const routines = deps.routines();
        if (routines?.schedulerState().unreadable) throw new Error("Saved routines could not be read.");
        return (routines?.listRoutines() ?? []).map((routine) => ({ id: routine.id, name: routine.name, botId: routine.botId, home: home(routine),
          writer: writtenBy(routine.id), files: (routine.attachments ?? []).map((file) => basename(file.path)) }));
      },
      deleteRoutine: (id: string) => { const routine = heldRoutineOf(deps.routines(), id); if (routine) { deps.routines()!.removeForBot(routine.botId, id); deps.authors?.remove(id); } },
      pauseRoutine: (id: string) => { if (heldRoutineOf(deps.routines(), id)?.enabled) deps.routines()!.update(id, { enabled: false }); },
      handRoutine: handToNobody,
    } satisfies Pick<TeamMemberLeftDeps, "routines" | "deleteRoutine" | "pauseRoutine" | "handRoutine">,
  };
}
