import { randomUUID } from "node:crypto";

import type { FollowUp } from "../../../shared/follow-up.ts";
import type { HeadlessClient } from "../client.ts";
import type { Queued } from "../workspace.ts";
import type { Said } from "./card.ts";
import { isNew, type Place } from "./places.ts";

type Rec = Record<string, any>;

export interface Outgoing {
  sendId: string;
  text: string;
  mentions: readonly string[];
  goal?: boolean;
  /** How it meets the turn that runs; none when nothing does. */
  followUp?: FollowUp | null;
  /** The person saw the card that waits here and writes on; else the line is refused when one opened meanwhile. */
  pastCards?: boolean;
}

/** A line the person sent that is no message yet. */
export interface Waiting {
  sendId: string;
  text: string;
  /** The room has it in its queue, which it tells only the one who sent it. */
  queueId?: string;
}

/** Everything the person asks of the server from the chat, and the lines still on their way there. */
export class Outbox {
  private readonly client: HeadlessClient;
  private readonly lines = new Map<string, Waiting[]>();
  /** The last send of each conversation: the next one goes once that is through, so they arrive in order. */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** What the new conversations became. */
  private readonly begun = new Map<string, Place>();
  /** The queued lines that were sent from here; a shared bot has other people's too. */
  private readonly own = new Set<string>();
  /** Queued lines the person took back or sent on, which are out of the queue before the server says so. */
  private readonly leaving = new Set<string>();

  constructor(client: HeadlessClient) {
    this.client = client;
  }

  private ask(place: Place, method: string, path: string, body: Rec = {}): Promise<Rec> {
    return this.client.json<Rec>(`/api/${place.room ? "groups" : "bots"}/${encodeURIComponent(place.owner)}${path}`,
      { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  of(threadId: string): readonly Waiting[] {
    return this.lines.get(threadId) ?? [];
  }

  /** The lines a room has in its queue. */
  queued(threadId: string): Queued[] {
    return this.of(threadId).flatMap(({ queueId, text }) => (queueId ? [{ queueId, text }] : []));
  }

  /** What is left of a queue once the lines are out that the person took from it. */
  waiting(lines: readonly Queued[]): Queued[] {
    return lines.filter(({ queueId }) => !this.leaving.has(queueId));
  }

  sentHere(queueId: string): boolean {
    return this.own.has(queueId);
  }

  private put(threadId: string, lines: readonly Waiting[]): void {
    if (lines.length) this.lines.set(threadId, [...lines]);
    else this.lines.delete(threadId);
  }

  /** The conversation has this message now. */
  arrived(threadId: string, { sendId, queueId }: { sendId?: string; queueId?: string }): void {
    this.put(threadId, this.of(threadId).filter((line) => !(sendId && line.sendId === sendId) && !(queueId && line.queueId === queueId)));
  }

  /** A room that no longer works has nothing left in its queue. */
  drained(threadId: string): void {
    this.put(threadId, this.of(threadId).filter((line) => !line.queueId));
  }

  /** Sends a line; the first one of a new conversation opens it, and `began` runs before the line goes there. */
  send(place: Place, line: Outgoing, began: (place: Place, answer: Rec) => void): Promise<Rec> {
    this.put(place.threadId, [...this.of(place.threadId), { sendId: line.sendId, text: line.text }]);
    const before = this.turns.get(place.threadId);
    const sent = (async () => {
      let to = place;
      try {
        await before?.catch(() => undefined);
        to = this.begun.get(place.threadId) ?? (isNew(place) ? await this.begin(place, line.sendId, began) : place);
        return await this.post(to, line);
      } catch (error) {
        this.arrived(to.threadId, line);
        throw error;
      }
    })();
    this.turns.set(place.threadId, sent);
    return sent;
  }

  private async begin(place: Place, sendId: string, began: (place: Place, answer: Rec) => void): Promise<Place> {
    const answer = await this.ask(place, "POST", "/tasks", { sendId, ...(place.room ? { activate: false } : { select: false }) });
    const to = { ...place, threadId: String(answer.task?.threadId) };
    this.begun.set(place.threadId, to);
    this.put(to.threadId, this.of(place.threadId));
    this.put(place.threadId, []);
    this.turns.set(to.threadId, this.turns.get(place.threadId)!);
    began(to, answer);
    return to;
  }

  private async post(place: Place, { sendId, text, mentions, goal, followUp, pastCards }: Outgoing): Promise<Rec> {
    const { threadId, room } = place;
    const answer = await this.ask(place, "POST", "/messages", { text, threadId, sendId, ...(mentions.length ? { mentions } : {}), ...(goal ? { mode: "goal" } : {}),
      ...(room ? {} : { ...(pastCards ? {} : { answer: "never" }), ...(followUp && !goal ? { followUp } : {}) }) });
    if (answer.queued) this.own.add(String(answer.queueId));
    if (!room || !answer.queued) this.arrived(threadId, { sendId });
    else {
      this.put(threadId, this.of(threadId).map((line) => (line.sendId === sendId ? { ...line, queueId: String(answer.queueId) } : line)));
      if (followUp === "steer") return this.steer(place, String(answer.queueId)).catch(() => answer);
    }
    return answer;
  }

  private async unqueue(place: Place, queueId: string, asked: Promise<Rec>): Promise<Rec> {
    this.leaving.add(queueId);
    let answer: Rec | undefined;
    try {
      answer = await asked;
      if (!answer.queued) for (const id of answer.queueIds ?? [queueId]) this.arrived(place.threadId, { queueId: id });
      return answer;
    } finally {
      if (!answer || answer.queued) this.leaving.delete(queueId);
    }
  }

  /** Sends a line that waits into the turn that runs. It stays in the queue when the turn cannot take it. */
  steer(place: Place, queueId: string, force = false): Promise<Rec> {
    return this.unqueue(place, queueId, this.ask(place, "POST", `/queue/${encodeURIComponent(queueId)}/steer`, { threadId: place.threadId, ...(force && place.room ? { force: true } : {}) }));
  }

  /** Takes a line that waits back out of the queue. */
  async takeBack(place: Place, queueId: string): Promise<void> {
    await this.unqueue(place, queueId, this.ask(place, "DELETE", `/queue/${encodeURIComponent(queueId)}`, { threadId: place.threadId }));
  }

  /** Stops the turn the person saw; one that began since goes on. */
  async stop(place: Place, turnId: string | undefined): Promise<void> {
    await this.ask(place, "POST", "/interrupt", { threadId: place.threadId, ...(place.room ? { stopId: randomUUID() } : turnId ? { turnId } : {}) });
  }

  /** Answers a card; `outcome` is "unavailable" when it was settled before this came. */
  answer({ threadId }: Place, requestId: string, said: Said): Promise<{ outcome?: string }> {
    return this.client.json(`/api/threads/${encodeURIComponent(threadId)}/respond`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId, ...said }) });
  }

  async change(place: Place, patch: Rec): Promise<void> {
    await this.ask(place, "PATCH", `/tasks/${encodeURIComponent(place.threadId)}`, patch);
  }

  async compact(place: Place): Promise<void> {
    await this.ask(place, "POST", "/compact", { threadId: place.threadId });
  }

  async seen(place: Place): Promise<void> {
    await this.ask(place, "POST", "/read", { threadId: place.threadId, reason: "seen" });
  }
}
