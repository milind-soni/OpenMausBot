// What may be sent across a link (server/bot-link/link.ts) once a person's places work together
// (`features.placesWorkTogether` on this place; off, everything here answers "send", as before): only work whose lineage
// started with the person who owns these places. The receiving place takes what a link carries as that person's own
// work, so work that a webhook, a Bot API key, an outside runtime or someone else's sign-in started stays in the place it
// started in.
//
// Security: decided from this place's own records of what started THIS turn (the run it belongs to, the line that
// began it, the origin the runtime recorded), never from what a turn says and never from a mark a conversation keeps for
// good: the owner's own line in a room a webhook once posted to is the owner's. Only evidence that the work was not the
// owner's keeps it here; work this place cannot trace to a typed line (a routine's, a continuation's) crosses as before.
import { outsideEvent } from "../host/outside-lineage.ts";
import type { RoutineRun } from "../routines.ts";

/** Where the runtime recorded work as started (server/runtime/types.ts OriginSource) by something that is never the owner. */
const NOT_OWNERS: ReadonlySet<string> = new Set(["webhook", "guest", "api", "external_runtime", "relay"]);
export const notOwnersSource = (source: string | undefined): boolean => source !== undefined && NOT_OWNERS.has(source);

/** What a bot is told when it hands such work to a bot of another place. */
export const LINK_NOT_OWNERS = "This work was not started by the person who owns these places (it came in from a webhook, an API key or someone else's sign-in), so it stays in this place and was not sent to the other one. Finish what you can here and say plainly what the person would need to do.";
/** The same while someone but the owner can sign in here, whoever started this work. */
export const LINK_OTHERS_SIGN_IN = "Someone other than the owner can sign in to this place now, so no work is sent from it to the person's other places and this was not sent. Finish what you can here and say plainly that the person can end the other sign-in under Devices, then ask again.";
/** What it is told when work that came in from one place is handed to a bot of another. */
export const LINK_NOT_PASSED_ON = "This work came in from another of the person's places, so it can only go back to that place and was not sent to this one. Finish what you can here and say plainly what the person would need to do.";

type Run = Pick<RoutineRun, "triggerSource" | "eventSource" | "waitSetBy">;
/** A line of a conversation, as far as who wrote it goes. */
export interface StartingLine { role?: string; kind?: string; webhookPost?: unknown; via?: string; relayed?: boolean }

export interface OwnerLineageDeps {
  /** The person's places work together here (`features.placesWorkTogether`). Off: nothing is kept back. */
  on(): boolean;
  /** Nobody but the owner can sign in to this place now. Off a Cloud a guest's line is not told apart from the owner's,
   * so while someone else can, nothing is sent. */
  single(): boolean;
  /** The routine run this conversation's turn belongs to now, if any. */
  run(threadId: string): Run | null | undefined;
  /** A guest of a Cloud drives this conversation's turn now, or the work handed to it. */
  guest(threadId: string, handoffId?: string): boolean;
  /** A Bot API key's conversation. */
  api(threadId: string): boolean;
  /** The newest words in a room thread: the line its next turn answers. */
  lastLine(threadId: string): StartingLine | undefined;
}

/** Security: a run an outside event started. The follow-up of a wait the person's own turn set is that person's still
 * (host/outside-lineage.ts outsideEvent), though it arrives as a webhook-kind run. */
const outsideRun = (run: Run | null | undefined): boolean => Boolean(run) && outsideEvent(run!);
const ownersWait = (run: Run | null | undefined): boolean => Boolean(run) && run!.triggerSource === "webhook" && !outsideEvent(run!);

/** Whether the rules for what is sent hold: where the person's places work together here (`flag`), and on a server its
 * owner's app had link My Cloud itself (link.ts `dials`, `dialed`), whatever that server's own flag reads. Security: a
 * record that can't be read counts as such a link. */
export function heldToOwner(flag: boolean, dials: () => ReadonlyArray<{ dialed?: boolean }>): boolean {
  if (flag) return true;
  try { return dials().some((one) => one.dialed === true); } catch { return true; }
}

export function createOwnerLineage(deps: OwnerLineageDeps) {
  const placeWide = (): string | null => (deps.single() ? null : LINK_OTHERS_SIGN_IN);
  return {
    /** The rules for what is sent hold here now. */
    on: (): boolean => deps.on(),
    /** A bot's turn in `threadId` hands work to a bot of another place: why it stays, or null. `external`: the caller is
     * an outside runtime, not one of this place's own turns. */
    turn(input: { threadId: string; handoffId?: string; external?: boolean }): string | null {
      if (!deps.on()) return null;
      if (input.external || outsideRun(deps.run(input.threadId)) || deps.guest(input.threadId, input.handoffId) || deps.api(input.threadId)) return LINK_NOT_OWNERS;
      return placeWide();
    },
    /** A room's turn for a member of another place, for what was just said in `threadId`: why it stays, or null. */
    room(threadId: string): string | null {
      if (!deps.on()) return null;
      const line = deps.lastLine(threadId);
      if (line?.webhookPost || line?.via === "api" || line?.relayed || outsideRun(deps.run(threadId)) || deps.guest(threadId)) return LINK_NOT_OWNERS;
      return placeWide();
    },
    /** As a hand-off leaves, whoever queued it: the origin the runtime recorded for it, and the conversation its root
     * runs in. Why it stays, or null. */
    recorded(source: string | undefined, rootThreadId: string | undefined): string | null {
      if (!deps.on() || !notOwnersSource(source)) return null;
      return source === "webhook" && rootThreadId !== undefined && ownersWait(deps.run(rootThreadId)) ? null : LINK_NOT_OWNERS;
    },
  };
}
export type OwnerLineage = ReturnType<typeof createOwnerLineage>;

/** The same reasons as a room shows them to the people in it, under the member that took no turn. */
const IN_A_ROOM: Readonly<Record<string, string>> = {
  [LINK_NOT_OWNERS]: "This was not started by the person who owns these places (it came in from a webhook, an API key or someone else's sign-in), so it was not sent to the other place.",
  [LINK_OTHERS_SIGN_IN]: "Someone other than the owner can sign in to this place now, so nothing is sent from it to the other places. End that sign-in under Devices, then ask again.",
  [LINK_NOT_PASSED_ON]: "A bot from another place asked for this, and what one place asks is not passed on to another. Ask this bot yourself.",
};
export const inARoom = (why: string): string => IN_A_ROOM[why] ?? why;
