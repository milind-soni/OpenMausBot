// Security invariant: an outside event's work is confined on a Team Cloud while it runs: the turn the event started, and
// everything that turn hands on, wherever and whenever that work runs (its origin, recorded by the harness, goes with it),
// and every routine it makes or changes (that routine's writer). The conversation keeps no mark: a person's own line
// there runs at their own level, whatever the event left in it. On a Cloud only its owner has used, and off a Cloud, an
// outside event's work runs at the owner's level. Confinement of work another person drives is a rule of its own
// (cloudGuestDriven's guest and writer branches).
import { CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import type { HandoffView } from "../coordinator.ts";
import { eventOrigin, type WorkOrigin } from "../peer-provenance.ts";
import type { RoutineRun } from "../routines.ts";
import type { Origin } from "../runtime/types.ts";
import { serverLine } from "../server-lines.ts";
import type { Store } from "../store.ts";

/** What a turn hears when it tries to carry outside work into a conversation that is not outside. */
export const OUTSIDE_STAYS_HERE = "This work came in from outside, so it stays in this conversation and can't reach that one. Finish it here and say plainly what a person would need to do.";

const ROUTINE_FROM_BEFORE = "server.outside.routineFromBefore";
const ROUTINE_FROM_OUTSIDE = "server.outside.routineFromOutside";
const CONVERSATION_FROM_BEFORE = "server.outside.conversationFromBefore";
const TURN_FROM_OUTSIDE = "server.outside.turnFromOutside";

const MAX_HOPS = 32;

/** An outside event started this run: every webhook-kind run but the follow-up of a wait a person's own turn set, which is
 * that person's work still. A wait with no such record (an older one, or one a turn that proved nothing set) stays outside. */
export const outsideEvent = (run: Pick<RoutineRun, "triggerSource" | "eventSource" | "waitSetBy">): boolean =>
  run.triggerSource === "webhook" && !(run.eventSource === "wait" && run.waitSetBy !== undefined);

/** Where the work a routine's run hands on started. A webhook's run on instructions the person set up hands work on as a
 * routine's run does, off a Team Cloud; its source stays "webhook", so it is still an outside event's work wherever that
 * confines (runtime-coordinator.ts legacyOrigin). */
export const routineRunOrigin = (run: Pick<RoutineRun, "routineId" | "triggerSource" | "eventSource" | "waitSetBy" | "ownInstructions">, place: { shared: boolean }): Origin =>
  run.triggerSource !== "webhook" ? { kind: "routine", source: "routine", ref: run.routineId }
    : { kind: run.ownInstructions && !place.shared && !run.eventSource ? "routine" : "outside", source: outsideEvent(run) ? "webhook" : "routine", ref: run.routineId };

export interface OutsideLineageDeps {
  /** A Cloud home of any kind. */
  home: boolean;
  team: boolean;
  /** A Cloud only its owner has ever used. */
  solo(): boolean;
  store: Pick<Store, "messagesFor" | "groupByThread">;
  /** This conversation's running turn was started confined. */
  confinedNow(threadId: string): boolean;
  activeRun(threadId: string): RoutineRun | null;
  /** The newest run in this conversation, ended or not. */
  lastRun(threadId: string): RoutineRun | null;
  /** The origin of the request this conversation works on, as the harness recorded it when its turn started. */
  requestOrigin(threadId: string): WorkOrigin | undefined;
  writer(routineId: string): string | undefined;
  /** A Bot API key's conversation made this routine. */
  keyWrote(routineId: string): boolean;
  /** Someone but the owner opened it, on a personal Cloud. */
  guestOpened(threadId: string): boolean;
  ownerPerson(person: string | undefined): boolean;
  // Read lazily: index.ts builds the coordinator after this module.
  node(id: string): HandoffView | undefined;
  /** The work handed into a conversation, ended work included. */
  inThread(threadId: string): HandoffView[];
  language(threadId: string): string | undefined;
}

export function createOutsideLineage(deps: OutsideLineageDeps) {
  const { store } = deps;

  /** The conversations that handed this work on, however deep. */
  function handedFrom(nodeId: string | undefined): string[] {
    const sources: string[] = [];
    let node = nodeId ? deps.node(nodeId) : undefined;
    for (let steps = 0; node && steps < MAX_HOPS; steps++) {
      if (node.id !== nodeId) sources.push(node.threadId);
      if (node.id === node.rootId) break;
      node = deps.node(node.parentId ?? node.rootId);
    }
    return sources;
  }

  const eventRun = (threadId: string): boolean => { const run = deps.activeRun(threadId); return run !== null && outsideEvent(run); };

  /** An outside event drove the work this conversation's turn is doing: its run, or the request that turn started with.
   * Asked while that turn runs: between turns the request is the one before. */
  const eventTurn = (threadId: string): boolean => eventRun(threadId) || eventOrigin(deps.requestOrigin(threadId));

  /** Where an outside event confines what it drives. */
  const eventsConfined = (): boolean => deps.home && deps.team;

  /** Work an outside event started was handed into this conversation. */
  const eventWorkIn = (threadId: string): boolean => deps.inThread(threadId).some((node) => eventOrigin(node.origin));

  /** A confined turn runs in Ask whatever the bot's own level, with no shell: on a Team Cloud the work an outside event
   * drives; on a personal Cloud someone else has used, what that person drives. A Cloud only its owner has used confines
   * only a routine a Bot API key's conversation wrote. */
  function cloudGuestDriven(threadId: string): boolean {
    if (!deps.home) return false;
    if (deps.confinedNow(threadId)) return true;
    const run = deps.activeRun(threadId);
    const writer = run ? deps.writer(run.routineId) : undefined;
    if (deps.team) return writer === CLOUD_OUTSIDE_KEY || eventRun(threadId);
    if (deps.solo()) return writer === CLOUD_OUTSIDE_KEY && deps.keyWrote(run!.routineId);
    if (deps.guestOpened(threadId)) return true;
    if (writer && !deps.ownerPerson(writer)) return true;
    if (!store.groupByThread(threadId)) return false;
    const person = store.messagesFor(threadId).findLast((line) => line.role === "user" && !line.peerAsk && line.sender?.id)?.sender?.id;
    return person !== undefined && !deps.ownerPerson(person);
  }

  /** Work a guest's turn hands a teammate is the guest's too, however deep; on a Team Cloud, work an outside event started
   * stays confined wherever it is handed, after the turn that handed it has ended too. */
  const cloudGuestDrivenHandoff = (nodeId: string | undefined, origin?: WorkOrigin): boolean => deps.home &&
    ((eventsConfined() && (eventOrigin(origin) || eventOrigin(nodeId ? deps.node(nodeId)?.origin : undefined))) || handedFrom(nodeId).some(cloudGuestDriven));

  /** Where the confinement rests on the conversation's own records, a thread opened from it would start with none, at the bot's own level. */
  const outsideWorkStaysHere = (threadId: string): boolean => cloudGuestDriven(threadId) && (deps.team || deps.solo());

  /** The one rule for every reach: confined work goes nowhere that is not confined already, or that holds an outside event's work. */
  const mayReach = (fromThreadId: string, toThreadId: string): boolean =>
    !cloudGuestDriven(fromThreadId) || cloudGuestDriven(toThreadId) || (eventsConfined() && eventWorkIn(toThreadId));

  /** A routine's runs are confined as this conversation is, so a confined turn may start it. */
  const routineRunsConfined = (routineId: string): boolean => {
    const writer = deps.writer(routineId);
    if (writer === CLOUD_OUTSIDE_KEY) return !deps.solo() || deps.keyWrote(routineId);
    return !deps.team && !deps.solo() && !deps.ownerPerson(writer);
  };

  /** A routine this conversation makes or changes now is outside work's: an outside event's on any Cloud someone besides
   * its owner has used, or confined work's. */
  const routineFromOutside = (threadId: string): boolean =>
    deps.home && ((!deps.solo() && eventTurn(threadId)) || outsideWorkStaysHere(threadId));

  /** Confined work, or the work an outside event drove on a Team Cloud after its turn has ended, or a run of one that ended
   * before its turn started: its problems reach a person, and nothing of it reaches memory on its own. */
  function confinedWork(threadId: string): boolean {
    if (cloudGuestDriven(threadId)) return true;
    if (!eventsConfined()) return false;
    const origin = deps.requestOrigin(threadId);
    if (origin) return eventRun(threadId) || eventOrigin(origin);
    const run = deps.lastRun(threadId);
    return run !== null && outsideEvent(run);
  }

  /** A level comes down a hand-off only from work a person or their routine started, or an outside event's where it runs at the owner's level. */
  const handsNoLevel = (threadId: string): boolean => cloudGuestDriven(threadId) || (deps.home && !deps.solo() && eventTurn(threadId));

  function confinedKey(threadId: string) {
    const run = deps.activeRun(threadId);
    const writer = run ? deps.writer(run.routineId) : undefined;
    if (run && writer === CLOUD_OUTSIDE_KEY) return ROUTINE_FROM_OUTSIDE;
    if (deps.team && (eventTurn(threadId) || eventWorkIn(threadId))) return TURN_FROM_OUTSIDE;
    return run && !deps.ownerPerson(writer) ? ROUTINE_FROM_BEFORE : CONVERSATION_FROM_BEFORE;
  }

  function confinedWhy(threadId: string): string {
    return serverLine(deps.language(threadId), confinedKey(threadId));
  }

  function guestEngineRefusal(threadId: string): string {
    const language = deps.language(threadId);
    return confinedKey(threadId) !== CONVERSATION_FROM_BEFORE
      ? serverLine(language, "server.outside.engineRefusal", { why: confinedWhy(threadId) })
      : serverLine(language, "server.outside.engineRefusalOldConversation");
  }

  return {
    mayReach, handsNoLevel, routineRunsConfined, routineFromOutside, eventRun, eventTurn, confinedWork,
    cloudGuestDriven, cloudGuestDrivenHandoff, outsideWorkStaysHere, confinedWhy, guestEngineRefusal,
  };
}
