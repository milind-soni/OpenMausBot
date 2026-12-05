// What may be sent across a link (server/bot-link/link.ts): only work whose lineage started with the person who owns
// these places. The receiving place takes what a link carries as that person's own work, so work that a webhook, a Bot
// API key, an outside runtime or someone else's sign-in started stays in the place it started in.
//
// Security: decided from this place's own records of where the work started, never from what a turn says, and only on
// evidence that it was not the owner's: work this place cannot trace to a typed line (a routine's, a continuation's) is
// still the owner's and crosses as before.

/** Where the runtime recorded work as started (server/runtime/types.ts OriginSource) by something that is never the owner. */
const NOT_OWNERS: ReadonlySet<string> = new Set(["webhook", "guest", "api", "external_runtime", "relay"]);
export const notOwnersSource = (source: string | undefined): boolean => source !== undefined && NOT_OWNERS.has(source);

/** What a bot is told when it hands such work to a bot of another place. */
export const LINK_NOT_OWNERS = "This work was not started by the person who owns these places (it came in from a webhook, an API key or someone else's sign-in), so it stays in this place and was not sent to the other one. Finish what you can here and say plainly what the person would need to do.";
/** The same while someone but the owner can sign in here, whoever started this work. */
export const LINK_OTHERS_SIGN_IN = "Someone other than the owner can sign in to this place now, so no work is sent from it to the person's other places and this was not sent. Finish what you can here and say plainly that the person can end the other sign-in under Devices, then ask again.";
/** What it is told when work that came in from one place is handed to a bot of another. */
export const LINK_NOT_PASSED_ON = "This work came in from another of the person's places, so it can only go back to that place and was not sent to this one. Finish what you can here and say plainly what the person would need to do.";

export interface OwnerLineageFacts {
  /** Someone but the owner can sign in to this place now (a member, or a guest by a link made for them). Their lines are
   * not told apart from the owner's off a Cloud, so while one can, nothing is sent. */
  othersSignIn: boolean;
  /** A webhook or an app event drove this conversation, or work handed to it. */
  outside: boolean;
  /** A guest of a Cloud drove this conversation or the work handed to it. */
  guest: boolean;
  /** A Bot API key's conversation. */
  api: boolean;
  /** Where the runtime recorded this turn's own work as started, when something but a chat line started it. */
  source?: string;
}

/** Security invariant: a line back means this conversation's work is never sent across a link; the line says why. */
export function notOwnersWork(facts: OwnerLineageFacts): string | null {
  if (facts.outside || facts.guest || facts.api || notOwnersSource(facts.source)) return LINK_NOT_OWNERS;
  return facts.othersSignIn ? LINK_OTHERS_SIGN_IN : null;
}

/** The same reasons as a room shows them to the people in it, under the member that took no turn. */
const IN_A_ROOM: Readonly<Record<string, string>> = {
  [LINK_NOT_OWNERS]: "This was not started by the person who owns these places (it came in from a webhook, an API key or someone else's sign-in), so it was not sent to the other place.",
  [LINK_OTHERS_SIGN_IN]: "Someone other than the owner can sign in to this place now, so nothing is sent from it to the other places. End that sign-in under Devices, then ask again.",
  [LINK_NOT_PASSED_ON]: "A bot from another place asked for this, and what one place asks is not passed on to another. Ask this bot yourself.",
};
export const inARoom = (why: string): string => IN_A_ROOM[why] ?? why;
