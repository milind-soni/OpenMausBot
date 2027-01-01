// Turns the person ended with Stop. Their chat shows one quiet "You stopped this." row and never an error for a
// turn they stopped; a Stop that names a turn already over (the second click of a double click) reaches nothing,
// so it can never land on the queued message that started next.
import { isStoppedTurnName, PERSON_STOPPED_TURN_NAME, STOPPED_TURN_NAME } from "../shared/client-cancel.ts";
import type { ResolvedSender } from "../shared/wire.ts";
import { parseStopId } from "./send-idempotency.ts";
import type { Message } from "./store.ts";

export class PersonStops {
  readonly #byThread = new Map<string, string | undefined>();
  readonly #by = new Map<string, ResolvedSender>();

  /** The person pressed Stop on the thread's live turn; `turnId` is undefined while that turn is still being
   * dispatched. A Stop that found nothing running or dispatching is no stop of anything. */
  stop(threadId: string, turnId: string | undefined, dispatching: boolean, by?: ResolvedSender): void {
    if (turnId === undefined && !dispatching) return;
    this.#byThread.set(threadId, turnId);
    if (by) this.#by.set(threadId, by);
    else this.#by.delete(threadId);
  }

  /** Who pressed that Stop, where several people use the server. */
  stopper(threadId: string): ResolvedSender | undefined {
    return this.#byThread.has(threadId) ? this.#by.get(threadId) : undefined;
  }

  stopped(threadId: string, turnId: string | undefined): boolean {
    if (!this.#byThread.has(threadId)) return false;
    const stopped = this.#byThread.get(threadId);
    return stopped === undefined || turnId === undefined || stopped === turnId;
  }

  /** A turn started: a mark for any other turn on the thread is over (even if that turn's end was lost), and a mark
   * made during a dispatch is dropped at this start too, since it named no turn. */
  turnStarted(threadId: string, turnId: string | undefined): void {
    if (this.#byThread.has(threadId) && this.#byThread.get(threadId) !== turnId) this.#forget(threadId);
  }

  /** A turn ended: its own stop goes, and so does one pressed during a dispatch; another turn's end leaves it be. */
  turnEnded(threadId: string, turnId: string | undefined): void {
    if (!this.#byThread.has(threadId)) return;
    const stopped = this.#byThread.get(threadId);
    if (stopped === undefined || stopped === turnId) this.#forget(threadId);
  }

  #forget(threadId: string): void {
    this.#byThread.delete(threadId);
    this.#by.delete(threadId);
  }
}

/** A Stop that names a turn reaches it only while it is still the thread's live turn; one that names none reaches
 * whatever runs, as older clients expect. */
export function stopReachesLiveTurn(named: string | undefined, live: string | undefined): boolean {
  return named === undefined || named === live;
}

/** The stopped row a turn ends with, or null when the turn already has one. */
export function stoppedTurnRow(
  messages: readonly Message[],
  turnId: string | undefined,
  byPerson: boolean,
  by?: ResolvedSender,
): Omit<Message, "id" | "at"> | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === "user") break;
    if (message.kind === "activity" && isStoppedTurnName(message.tool?.name ?? "") && message.turnId === turnId) return null;
  }
  return { role: "bot", kind: "activity", tool: { name: byPerson ? PERSON_STOPPED_TURN_NAME : STOPPED_TURN_NAME, ok: true }, turnId, ...(byPerson && by ? { stoppedBy: by } : {}) };
}

/** What a room's Stop names: its thread, the turn there it was pressed on, and the id its resends share. */
export function parseRoomStop(raw: unknown): { threadId?: string; turnId?: string; stopId?: string } | { error: string } {
  if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) return { error: "body must be a JSON object" };
  const body: { threadId?: unknown; turnId?: unknown; stopId?: unknown } = raw ?? {};
  const { threadId, turnId } = body, stopId = parseStopId(body.stopId);
  if (threadId !== undefined && (typeof threadId !== "string" || !/^[\w-]+$/.test(threadId))) return { error: "threadId must be a task id" };
  if (stopId === null) return { error: "stopId must be a client-generated id" };
  if (turnId !== undefined && (typeof turnId !== "string" || !turnId || turnId.length > 200 || threadId === undefined)) return { error: "turnId must name a turn in threadId" };
  return { threadId, turnId, stopId };
}
