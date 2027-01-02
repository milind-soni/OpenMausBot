// Who may use a Mac lent to an OMB Cloud home: only a turn the harness can prove acts for the owner (a conversation they
// started from their own admin-scoped device, a room member answering their own line there, or a routine they wrote or
// started by hand), in a conversation they opened that has never held anybody else's words, since a resumed session
// carries everything said in it. Webhooks, guests, work handed in from elsewhere and anything unprovable never can.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import type { WorkOrigin } from "./peer-provenance.ts";
import type { RoutineRunTrigger } from "./routines.ts";

type Card = { requestId?: string; answered?: string; answeredText?: string; dismissed?: boolean; autoApplied?: boolean; answeredBy?: { kind: string; person?: string } };
/** `ownerRoutineId`: the server's own tag on a routine run's prompt line, set only when that run was the owner's (index.ts). */
type Line = { id: string; role: string; peerAsk?: unknown; sender?: { id?: string }; card?: Card; automated?: boolean; ownerRoutineId?: string };

export type CheckBackWake = { id: string; ownerLine: string };

/** The check-back a request works for: a wake's own (`null`: a wake with none of its own, which never takes an earlier
 * one's), else the one `kept` from the same request it continues. */
export function requestCheckBack(own: CheckBackWake | null | undefined, kept: CheckBackWake | undefined): { checkBack?: CheckBackWake } {
  const checkBack = own === undefined ? kept : own;
  return checkBack ? { checkBack } : {};
}

export interface CloudLendingTurn {
  request: { messageId?: string; generations: ReadonlySet<string>; stopped?: boolean; automation?: RoutineRunTrigger; origin?: WorkOrigin;
    /** A check-back's wake, set by a turn that answered `ownerLine` and could use the lent computer then (host/check-backs.ts). */
    checkBack?: CheckBackWake } | undefined;
  generation: string;
  thread: readonly Line[];
  /** Whoever opened the conversation chose its title, so they must be the owner too. */
  starters?: readonly (string | undefined)[];
  /** Words someone else chose: a "post" webhook's payload, or a report of a routine the owner did not write. */
  reportsFromOthers?: boolean;
  /** A bot opened the conversation: with work another bot handed in, or with its own words from wherever it was. Those
   * words start the conversation's session, but they are no line in it. */
  botOpened?: boolean;
  /** A hand-off from a turn that could itself use the lent computer opened it, and nothing else has been handed in since
   * (`TaskOpenedBy.forOwner`): counts for the lent computer alone. */
  openedForOwner?: boolean;
  ownerPerson: (person: string | undefined) => boolean;
  cardAnswerer: (card: Card) => string | undefined;
  routineRun: () => RoutineRunOwnership | null;
  /** A routine still the owner's own: an earlier run's prompt line tagged with it (`ownerRoutineId`) is theirs too. */
  ownersRoutine?: (routineId: string) => boolean;
}

export type RoutineRunOwnership = { triggerSource: RoutineRunTrigger; ownerStarted: boolean; ownerAuthored: boolean };

/** A routine's run acts for the owner: one they wrote, never a webhook's or the API's, and by hand only when they started it. */
export function ownersRoutineRun(automation: RoutineRunTrigger | undefined, run: RoutineRunOwnership | null): boolean {
  return automation !== undefined && automation !== "webhook" && automation !== "api" && run !== null && run.triggerSource !== "webhook" &&
    run.ownerAuthored && (run.triggerSource !== "manual" || run.ownerStarted);
}

const personOf = (line: Line | undefined) => line?.role === "user" && !line.peerAsk ? line.sender?.id : undefined;

/** Security invariant: work handed on inherits the lent computer only from a turn that could itself use it when it handed
 * it on, recorded by the harness at that moment (HandedPeople, the origin's `lends`). So it never reaches further than
 * that turn already did, and only the owner's own line ever starts such a chain: a routine, a webhook or an unproven
 * hand-off has no such record. */
export function handedOnForOwner(turn: CloudLendingTurn): boolean {
  const origin = turn.request?.automation === undefined ? turn.request?.origin : undefined;
  return origin?.kind === "user" && origin.lends === true && turn.ownerPerson(origin.person);
}

/** This turn answers a line the owner wrote: no run of a routine or a webhook, and no line a bot handed in. */
export function answersOwnersLine(turn: CloudLendingTurn): boolean {
  const { request } = turn;
  if (!request?.messageId || request.stopped || request.automation !== undefined || !request.generations.has(turn.generation)) return false;
  return turn.ownerPerson(personOf(turn.thread.find((line) => line.id === request.messageId)));
}

export type CloudLendingRefusal = "unproven" | "not-owner" | "someone-else";

/** What a refused call hears after the words for the person, since a bot told "start a new conversation" does it itself. */
export const ONLY_THE_PERSON = "Only the person can change this. Stop trying to reach it: asking again, a conversation you open yourself and work you hand to another bot can't use it either. Tell them the above in their language, then end your turn.";

/** What a refused call hears when a card in the chat lets the owner lift the refusal right there. */
export const ON_THE_CARD = "Don't call this again or try another way. End your turn and say in one line that you're waiting for them: you carry on by itself once they allow it.";

/** Why a turn can't use the lent computer, in the words its bot says and a refused call answers, once every gate is
 * checked: each way out it names works. `room`: a group chat. `fromBefore`: each line that is not the owner's is one of theirs
 * the Cloud cannot prove, written before My Cloud carried their name on their lines. `botOpened`: a bot opened it. `outside`: no other person wrote here,
 * a webhook or a routine they didn't write did. `memoryChanged`: this bot is locked whichever conversation asks. `onCard`: a
 * card in this chat lets them lift it. `checkBack`: the turn is a check-back's wake. */
export function cloudLendingRefusalText(why: CloudLendingRefusal | "memory-changed", { room, fromBefore, botOpened = false, outside = false, memoryChanged = false, onCard = false, checkBack = false, device }: { room: boolean; fromBefore: boolean; botOpened?: boolean; outside?: boolean; memoryChanged?: boolean; onCard?: boolean; checkBack?: boolean; device: "Mac" | "PC" | "computer" | "Chrome" }): string {
  const yours = `your ${device}`;
  const fresh = room ? "Start a new thread in this group chat to use it." : "Start a new conversation with this bot to use it.";
  if (onCard) return `${checkBack ? "This check-back woke on its own" : why === "memory-changed" || memoryChanged ? "This bot's memory was changed in a conversation you didn't write" : botOpened ? "A bot opened this conversation" : "A webhook or a routine you didn't write posted in this conversation"}, so it can't use ${yours} until you allow it on the card in this chat.`;
  if (why === "memory-changed" || memoryChanged) {
    const next = why === "memory-changed" ? "ask again here"
      : room ? (why === "someone-else" ? "start a new thread in this group chat and ask there" : "ask here yourself")
      : "start a new conversation with this bot and ask there";
    return `This bot's memory was changed in a conversation you didn't write, so it can't use ${yours}. In this bot's settings, open Memory, check what changed and tap Mark reviewed, then ${next}.`;
  }
  if (why === "someone-else" && fromBefore) return `This conversation has messages from before My Cloud, so it can't use ${yours}. ${fresh}`;
  if (why === "someone-else" && botOpened) return `A bot opened this conversation, so it can't use ${yours}. ${fresh}`;
  if (why === "someone-else" && outside) return `A webhook or a routine you didn't write posted in this conversation, so it can't use ${yours}. ${fresh}`;
  if (why === "someone-else") return `Someone else wrote in this conversation, so it can't use ${yours}. ${room ? fresh : "Start a new conversation to use it."}`;
  if (room) return `Only your own messages in a group chat, and the bots that answer them there, can use ${yours}. Ask here yourself to use it.`;
  return `Only conversations you start with a bot, and routines you wrote, can use ${yours}. Start a new conversation with this bot to use it.`;
}

/** A routine's run that isn't proven the owner's (changed or made outside their chats): saving it in its editor renews it. */
export function changedRoutineRefusalText(name: string, device: "Mac" | "PC" | "computer"): string {
  return `"${name}" can't use your ${device} because it isn't confirmed as yours: it was last changed or made outside your own chats. Open it and save it to make it yours again.`;
}

/** On a team nobody's own computer is lent: the team's bots use the team's cloud computer. */
export function teamLendingRefusal(team: string): string {
  return `${team}'s bots never use anyone's own computer; they use ${team}'s cloud computer.`;
}

/** Where MausBot's browser link may lend the person's Chrome: never a team Cloud or a hosted workspace. */
export type LinkPlace = "team" | "hosted" | "lends";

/** What decides whether a place lends Chrome at all. `oneOwner`: a server only its one owner signs in to. */
export interface ChromeLinkFacts { place: LinkPlace; desktop: boolean; personalCloud: boolean; oneOwner: boolean; sharedComputers: boolean }

/** This computer, the person's own Cloud, and a server with one owner or with shared computers on lend Chrome. */
export function chromeLinkLends(facts: ChromeLinkFacts): boolean {
  return facts.place === "lends" && (facts.desktop || facts.personalCloud || facts.oneOwner || facts.sharedComputers);
}

/** A session may open a link: on a personal Cloud only its owner's; elsewhere the one owner's, or anyone's while shared
 * computers are on. */
export function chromeLinkAllowed(facts: ChromeLinkFacts, session: { admin: boolean; ownLender: boolean }): boolean {
  if (!chromeLinkLends(facts)) return false;
  if (facts.personalCloud) return session.admin;
  return session.ownLender || facts.sharedComputers;
}

/** Security invariant: a turn uses the person's Chrome only under the rule every lent computer has (its own provable line or
 * work handed on for it, this turn generation, a conversation nobody else wrote in or answered a card in, a routine the
 * person wrote), with `turn.ownerPerson` naming the link's person; a team Cloud or a hosted workspace never. */
export function linkLendingRefusal(place: LinkPlace, turn: CloudLendingTurn | null): CloudLendingRefusal | "not-here" | null {
  if (place !== "lends") return "not-here";
  return turn ? judgeCloudTurn(turn, true) : "unproven";
}

/** Who may use the lent computer. */
export function cloudHomeLendingRefusal(turn: CloudLendingTurn): CloudLendingRefusal | null {
  return judgeCloudTurn(turn, true);
}

/** Security invariant: everything else a turn gets for being the owner's (writing the bot's memory, the owner's phones, not
 * being watched for what it writes) takes the owner's own conversation: work handed on for them never counts. */
export function cloudHomeOwnTurnRefusal(turn: CloudLendingTurn): CloudLendingRefusal | null {
  return judgeCloudTurn(turn, false);
}

function judgeCloudTurn(turn: CloudLendingTurn, handOffsCount: boolean): CloudLendingRefusal | null {
  const { request } = turn;
  if (!request || request.stopped || !request.generations.has(turn.generation)) return "unproven";
  // A hand-off carries its request with no line of the owner's, only the harness's record that it was handed on for them.
  const handed = handOffsCount && handedOnForOwner(turn);
  let owner = handed;
  if (!handed) {
    if (!request.messageId) return "unproven";
    const index = turn.thread.findIndex(line => line.id === request.messageId);
    if (index < 0) return "unproven";
    if (request.automation === undefined) {
      owner = turn.ownerPerson(personOf(turn.thread[index]));
    } else {
      owner = ownersRoutineRun(request.automation, turn.routineRun());
    }
  }
  if (!owner) return "not-owner";
  // A conversation someone else opened (and named) is theirs, whoever writes in it.
  if (turn.starters?.some((person) => person !== undefined && !turn.ownerPerson(person))) return "someone-else";
  if ((turn.botOpened && !(handOffsCount && turn.openedForOwner)) || turn.reportsFromOthers) return "someone-else";
  // No line (sent, queued, steered or handed in) and no card answer by anyone else, ever; a routine's own prompt names nobody.
  const clean = ownerOnlyConversation(turn.thread, turn.ownerPerson, turn.cardAnswerer,
    request.automation !== undefined ? request.messageId : undefined, turn.ownersRoutine);
  return clean ? null : "someone-else";
}

/** Every user line and every answered card is the owner's; the same test gates what feeds a turn on a Cloud home. */
export function ownerOnlyConversation(
  thread: readonly Line[],
  ownerPerson: (person: string | undefined) => boolean,
  cardAnswerer: (card: Card) => string | undefined,
  exempt?: string,
  ownersRoutine?: (routineId: string) => boolean,
): boolean {
  const owned = new Map<string, boolean>();
  return thread.every(line =>
    (line.role !== "user" || line.id === exempt || ownerPerson(personOf(line)) || ownersRoutineLine(line, ownersRoutine, owned)) &&
    (!answeredByPerson(line.card) || ownerPerson(cardAnswerer(line.card!))));
}

/** An earlier run's prompt line of a routine still the owner's, which the server tagged when that run was theirs; each
 * routine is looked up once per conversation (`owned`), as a kept conversation holds one such line per run. */
function ownersRoutineLine(line: Line, ownersRoutine: ((routineId: string) => boolean) | undefined, owned: Map<string, boolean>): boolean {
  const routineId = line.ownerRoutineId;
  if (!routineId || !line.automated || line.sender || line.peerAsk || !ownersRoutine) return false;
  if (!owned.has(routineId)) owned.set(routineId, ownersRoutine(routineId));
  return owned.get(routineId) === true;
}

/** The harness's own settlements (dismissed, unavailable, a bot's change applied on its own, or a question a bot decided)
 * carry nobody's words. */
export function answeredByPerson(card: Card | undefined): boolean {
  if (!card || card.answeredBy?.kind === "bot") return false;
  return (Boolean(card.answered) && card.answered !== "unavailable" && card.dismissed !== true && card.autoApplied !== true) || Boolean(card.answeredText);
}

type RoutineShape = {
  botIds?: readonly string[] | null;
  prompt?: string; target?: unknown; botId?: string; groupId?: string; attachments?: { id: string; path: string }[];
  schedule?: unknown; runOn?: string;
};

/** The scheduler never rewrites these fields, so any edit by someone else changes the fingerprint. */
export function routineFingerprint(routine: RoutineShape): string {
  const attachments = (routine.attachments ?? []).map(attachment => [attachment.id, attachment.path]);
  return createHash("sha256").update(JSON.stringify([
    routine.prompt ?? "", routine.target ?? null, routine.botId ?? "", routine.groupId ?? null, attachments,
    routine.schedule ?? null, routine.runOn ?? null,
    ...(routine.botIds?.length ? [routine.botIds] : []),
  ])).digest("hex");
}

const authorsFile = z.object({
  version: z.literal(1),
  routines: z.record(z.string().max(128), z.string().regex(/^[a-f0-9]{64}$/)),
  writers: z.record(z.string().max(128), z.string().regex(/^p_[\w-]{22}$/)).optional(),
}).strict();

/** A missing or damaged file means none: it never grants anything by being absent. */
export function createCloudRoutineAuthors(file: string) {
  let routines: Record<string, string> = {};
  let writers: Record<string, string> = {};
  try {
    if (existsSync(file)) {
      const stat = lstatSync(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1_000_000) {
        const parsed = authorsFile.parse(JSON.parse(readFileSync(file, "utf8")));
        routines = parsed.routines;
        writers = parsed.writers ?? {};
      }
    }
  } catch { routines = {}; writers = {}; }
  const save = (nextRoutines = routines, nextWriters = writers) => writeFileAtomic(file, JSON.stringify({ version: 1, routines: nextRoutines, writers: nextWriters }), { mode: 0o600 });
  return {
    record(id: string, routine: RoutineShape) { routines = { ...routines, [id]: routineFingerprint(routine) }; save(); },
    forget(id: string) { if (Object.hasOwn(routines, id)) { const next = { ...routines }; delete next[id]; routines = next; save(); } },
    /** Security invariant: what outside work wrote stays outside until a person saves it or their own turn changes it
     * (`byPerson`); any other bot's change never makes it nobody's. */
    wrote(id: string, person: string, byPerson = false) { if (writers[id] !== person && (byPerson || !(writers[id] === CLOUD_OUTSIDE_KEY && person === CLOUD_NOBODY_KEY))) { writers = { ...writers, [id]: person }; save(); } },
    directGroupWriter(id: string, actor: string | null, outside: boolean): string {
      if (outside) return CLOUD_OUTSIDE_KEY;
      return actor && Object.hasOwn(writers, id) && writers[id] === actor ? actor : CLOUD_NOBODY_KEY;
    },
    restoreScheduleWriter(previousId: string, id: string, routine: RoutineShape | null | undefined,
      ownerKey: string | null, ownersBefore: boolean, team: boolean, mode?: "outside" | "regular" | "retry") {
      if (!routine) throw new Error("The restored schedule is no longer available");
      const owner = ownersBefore && ownerKey;
      if (previousId === id) return this.restoreGroupUpdate(id, ownerKey, owner ? routine : undefined, mode);
      this.restoreGroup(id, owner || this.restoredWriter(previousId, team), owner ? routine : undefined);
    },
    restoreGroupUpdate(id: string, ownerKey: string | null, owned?: RoutineShape, mode: "outside" | "regular" | "retry" = "regular") {
      const current = Object.hasOwn(writers, id) ? writers[id] : undefined;
      if (mode === "retry") {
        if (!owned) {
          if (current === ownerKey || Object.hasOwn(routines, id)) throw new Error("Unverified schedule owner");
          return;
        }
        if (current === ownerKey && routines[id] === routineFingerprint(owned)) return;
        if (current !== ownerKey) this.forget(id);
        throw new Error("Unverified schedule owner");
      }
      const next = { ...routines };
      const nextWriters = { ...writers };
      if (owned && ownerKey && (current === ownerKey || !current || (mode === "outside" && current === CLOUD_OUTSIDE_KEY))) {
        next[id] = routineFingerprint(owned);
        nextWriters[id] = ownerKey;
      } else {
        delete next[id];
        if (current === ownerKey) nextWriters[id] = CLOUD_NOBODY_KEY;
      }
      save(next, nextWriters);
      routines = next;
      writers = nextWriters;
    },
    restoreGroup(id: string, writer: string, owned?: RoutineShape) {
      if (Object.hasOwn(writers, id) || Object.hasOwn(routines, id)) return;
      const nextWriters = { ...writers, [id]: writer };
      const nextRoutines = owned ? { ...routines, [id]: routineFingerprint(owned) } : routines;
      save(nextRoutines, nextWriters);
      writers = nextWriters;
      routines = nextRoutines;
    },
    restoredWriter(id: string, teamGroup: boolean): string {
      const previous = Object.hasOwn(writers, id) ? writers[id] : undefined;
      return previous && (teamGroup || previous === CLOUD_OUTSIDE_KEY) ? previous : CLOUD_NOBODY_KEY;
    },
    writer(id: string): string | undefined { return Object.hasOwn(writers, id) ? writers[id] : undefined; },
    remove(id: string) {
      if (!Object.hasOwn(routines, id) && !Object.hasOwn(writers, id)) return;
      const nextRoutines = { ...routines }; delete nextRoutines[id]; routines = nextRoutines;
      const nextWriters = { ...writers }; delete nextWriters[id]; writers = nextWriters;
      save();
    },
    authored(id: string, routine: RoutineShape) { return Object.hasOwn(routines, id) && routines[id] === routineFingerprint(routine); },
    recorded(id: string): boolean { return Object.hasOwn(routines, id); },
    /** Writes the file even when nothing changed: its presence says records are being kept. */
    persist() { save(); },
    people(): Set<string> { return new Set(Object.values(writers)); },
    reassign(move: (person: string) => boolean, to: string): string[] {
      const moved: string[] = [];
      const next = { ...writers };
      for (const [id, person] of Object.entries(writers)) if (person !== to && move(person)) { next[id] = to; moved.push(id); }
      if (moved.length) { writers = next; save(); }
      return moved;
    },
  };
}
