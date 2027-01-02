// What a person has written on a card or over a message and not sent. Security: in this page's memory only, never in
// the browser's storage. Leaving out secrets is a best effort: one that isn't recognized stays until its card or message
// is done with or the page reloads.
import type { ServerFrame } from "../../shared/wire";
import type { Message } from "@/state/store";
import { listenLiveFrames } from "./live-events";
import { placeKeyOf } from "../../shared/place-ids";
import { decidedByBot, questionWaits } from "./question-card";
import { onSessionEnded } from "./session-ended";

/** `card`: the card's own answers. `inbox`: the inbox panel's. `own`: the person's answer to a question a bot decided. */
export type AnswerPart = "card" | "inbox" | "own";
/** `mail` and `block`: an edit of a Gmail draft's card or of text to reuse. `message`: of a sent message, one in a conversation. */
export type EditPart = "mail" | "block" | "message";
/** A conversation of another place carries that place in its id. `id`: the question's request, or the message the card is. */
export interface DraftSpot { threadId: string; id: string; part: AnswerPart | EditPart }

export const MAX_KEPT_DRAFTS = 200;
const kept = new Map<string, DraftSpot & { value: unknown }>();
const keyOf = ({ threadId, id, part }: DraftSpot) => JSON.stringify([threadId, id, part]);

export const keptDraft = (spot: DraftSpot): unknown => kept.get(keyOf(spot))?.value;

export function keepDraft(spot: DraftSpot, value: unknown): void {
  const key = keyOf(spot);
  kept.delete(key);
  if (value === undefined) return;
  kept.set(key, { ...spot, value });
  if (kept.size > MAX_KEPT_DRAFTS) kept.delete(kept.keys().next().value!);
}

/** Forgets what was saved or sent, unless something newer was written there since. Compared by value: a card that was
 * left and opened again made its own copy. */
export function forgetSent(spot: DraftSpot, sent: unknown): void {
  if (JSON.stringify(keptDraft(spot)) === JSON.stringify(sent)) keepDraft(spot, undefined);
}

/** One sent message of a conversation can be edited at a time. */
const messageSpot = (threadId: string): DraftSpot => ({ threadId, id: "", part: "message" });
export interface MessageEdit { messageId: string; text: string }
export const keptMessageEdit = (threadId: string): MessageEdit | undefined => keptDraft(messageSpot(threadId)) as MessageEdit | undefined;
export const keepMessageEdit = (threadId: string, edit: MessageEdit | undefined): void => keepDraft(messageSpot(threadId), edit);

function forget(gone: (spot: DraftSpot) => boolean): void {
  for (const [key, spot] of kept) if (gone(spot)) kept.delete(key);
}

export const forgetKeptDrafts = (): void => kept.clear();

/** Whether a card still takes what was written in that part of it. */
export const takesAnswer = (card: NonNullable<Message["card"]>, part: DraftSpot["part"]): boolean => (part === "own" ? decidedByBot(card) : questionWaits(card));

/** A question and its copy in the inbox stand in two conversations of one place and share the request. */
function forgetSettled(threadId: string, card: Message["card"]): void {
  if (!card?.requestId) return;
  forget((spot) => spot.id === card.requestId && placeKeyOf(spot.threadId) === placeKeyOf(threadId) && !takesAnswer(card, spot.part));
}

function onFrame(frame: ServerFrame): void {
  if (frame.kind === "message" || frame.kind === "message.patch") {
    const message = frame.message as Message | undefined;
    forgetSettled(frame.threadId, message?.card);
    if (message?.emailDraft?.sentAt) keepDraft({ threadId: frame.threadId, id: message.id, part: "mail" }, undefined);
  } else if (frame.kind === "thread.deleted") forget((spot) => frame.threadIds.includes(spot.threadId));
}

/** Forgets what is settled, on whatever device, what is deleted, and everything once another account is in use. */
export function followKeptDrafts(): () => void {
  const accounts = window.ogb?.accounts;
  let signedIn: string | null | undefined;
  const readAccount = () => void accounts?.list().then(({ active }) => {
    const now = active?.id ?? null;
    if (signedIn !== undefined && signedIn !== now) forgetKeptDrafts();
    signedIn = now;
  }).catch(() => {});
  readAccount();
  const stops = [listenLiveFrames({ onFrame }), onSessionEnded(forgetKeptDrafts), accounts?.onChanged(readAccount)];
  return () => { for (const stop of stops) stop?.(); forgetKeptDrafts(); };
}
