// What a person has written on a card or over a message and not sent. Security: in this page's memory only, never in
// the browser's storage. Leaving out secrets is a best effort: one that isn't recognized stays until its card or message
// is done with or the page reloads. An edit of a sent message that the server refused is kept unchecked until its editor
// is open again: the person just tried to send exactly that text.
import type { ServerFrame } from "../../shared/wire";
import type { Message } from "@/state/store";
import { listenLiveFrames } from "./live-events";
import { placeKeyOf } from "../../shared/place-ids";
import { decidedByBot, questionWaits } from "./question-card";
import { onSessionEnded } from "./session-ended";

/** `card`: the card's own answers. `inbox`: the inbox panel's. `own`: the person's answer to a question a bot decided. */
export type AnswerPart = "card" | "inbox" | "own";
/** `mail` and `block`: an edit of a Gmail draft's card or of text to reuse. `message`: of a sent message. `reply`: a reply
 * to a line of the inbox. */
export type EditPart = "mail" | "block" | "message" | "reply";
/** A conversation of another place carries that place in its id. `id`: the question's request, or the message the card is. */
export interface DraftSpot { threadId: string; id: string; part: AnswerPart | EditPart }

export const MAX_KEPT_DRAFTS = 200;
const kept = new Map<string, DraftSpot & { value: unknown; refusal?: string }>();
const onTheirWay = new Map<string, DraftSpot & { send: symbol }>();
type OnRefused = (value: unknown, reason: string | undefined) => void;
const waiting = new Map<string, Set<OnRefused>>();
const keyOf = ({ threadId, id, part }: DraftSpot) => JSON.stringify([threadId, id, part]);

export const keptDraft = (spot: DraftSpot): unknown => kept.get(keyOf(spot))?.value;

/** Why the last text sent from that spot was refused, until the next one is sent. */
export const keptRefusal = (spot: DraftSpot): string | undefined => kept.get(keyOf(spot))?.refusal;

export const keepDraft = (spot: DraftSpot, value: unknown): void => keep(spot, value, keptRefusal(spot));

function keep(spot: DraftSpot, value: unknown, refusal: string | undefined): void {
  const key = keyOf(spot);
  kept.delete(key);
  if (value === undefined && refusal === undefined) return;
  kept.set(key, { ...spot, value, refusal });
  if (kept.size > MAX_KEPT_DRAFTS) kept.delete(kept.keys().next().value!);
}

/** Forgets what was saved or sent, unless something newer was written there since. Compared by value: a card that was
 * left and opened again made its own copy. */
export function forgetSent(spot: DraftSpot, sent: unknown): void {
  if (JSON.stringify(keptDraft(spot)) === JSON.stringify(sent)) keepDraft(spot, undefined);
}

/** Forgets a text that is being sent. Call the result when it is refused: true once the text is kept again. It stays
 * forgotten after a newer send or newer words there, and after everything of that conversation or account was forgotten. */
export function sendDraft(spot: DraftSpot, value: unknown): (reason?: string) => boolean {
  const key = keyOf(spot), send = Symbol();
  kept.delete(key);
  onTheirWay.set(key, { ...spot, send });
  return (reason) => {
    if (onTheirWay.get(key)?.send !== send) return false;
    const newer = kept.has(key);
    if (!newer) keep(spot, value, reason);
    else if (reason) keep(spot, keptDraft(spot), reason);
    for (const listener of waiting.get(key) ?? []) listener(newer ? undefined : value, reason);
    return !newer;
  };
}

/** Hears when a text sent from that spot was refused, for an editor opened there meanwhile. `value`: the text, or undefined
 * when newer words are kept there. Silent once everything of that conversation or account was forgotten. */
export function onSendRefused(spot: DraftSpot, listener: OnRefused): () => void {
  const key = keyOf(spot), listeners = waiting.get(key) ?? new Set();
  waiting.set(key, listeners.add(listener));
  return () => {
    listeners.delete(listener);
    if (!listeners.size && waiting.get(key) === listeners) waiting.delete(key);
  };
}

/** What was written last in that part of a conversation. */
export function newestDraftId(threadId: string, part: DraftSpot["part"]): string | null {
  return [...kept.values()].findLast((spot) => spot.threadId === threadId && spot.part === part)?.id ?? null;
}

function forget(gone: (spot: DraftSpot) => boolean): void {
  for (const drafts of [kept, onTheirWay]) for (const [key, spot] of drafts) if (gone(spot)) drafts.delete(key);
}

export const forgetKeptDrafts = (): void => forget(() => true);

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
