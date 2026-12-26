import { redactSecretsInText } from "../../shared/redact.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { botColour } from "../terminal/faces.ts";
import type { HeadlessClient } from "./client.ts";
import { follow, type Frame } from "./follow.ts";
import { LiveTurns } from "./live.ts";
import type { Speaker } from "./transcript.ts";

type Rec = Record<string, any>;

export const readFleet = (client: HeadlessClient): Promise<Rec> => client.json<Rec>("/api/bots?messages=0");

export async function pausedBots(client: HeadlessClient): Promise<Set<string> | null> {
  const paused = await client.json<Rec>("/api/paused").catch(() => null);
  return Array.isArray(paused?.heldBots) ? new Set(paused.heldBots) : null;
}

/** Bot frames then carry only the thread that changed, and no pictures of screens come. */
const QUERY = { screens: "off", frames: "thread" };

/** A line that goes once the turn is over. */
export interface Queued {
  queueId: string;
  text: string;
  why?: string;
  /** Who else sent it, where several people write. */
  sender?: unknown;
}

/** The bots, rooms and running turns of a server, kept as they are now by its live frames. */
export class Workspace {
  bots: Rec[] = [];
  rooms: Rec[] = [];
  sections: string[] = [];
  /** The paused bots; null when this sign-in may not know. */
  held: ReadonlySet<string> | null = null;
  /** Messages waiting for a running turn to end, by conversation. */
  queues: Record<string, Queued[]> = {};
  readonly turns = new LiveTurns();
  private readonly client: HeadlessClient;

  constructor(client: HeadlessClient) {
    this.client = client;
  }

  /** Reads everything; returns the cursor its frames go on from. */
  async read(): Promise<string | undefined> {
    const [fleet, held] = await Promise.all([readFleet(this.client), pausedBots(this.client)]);
    this.held = held;
    this.bots = fleet.bots ?? [];
    this.rooms = fleet.groups ?? [];
    this.sections = fleet.sections ?? [];
    this.queues = fleet.botQueuedMessages ?? {};
    return typeof fleet.cursor === "string" ? fleet.cursor : undefined;
  }

  bot(id: string | undefined): Rec | undefined {
    return this.bots.find((bot) => bot.id === id);
  }

  speaker(id: string | undefined, name = "Bot"): Speaker {
    const bot = this.bot(id);
    return { name: redactSecretsInText(String(bot?.name ?? name)), colour: botColour(bot ?? {}) };
  }

  /** The bot or room a conversation belongs to. */
  owner(threadId: string): { bot?: Rec; room?: Rec } {
    const holds = (one: Rec) => one.threadId === threadId || (one.tasks ?? []).some((task: Rec) => task.threadId === threadId);
    const bot = this.bots.find(holds);
    const room = bot ? undefined : this.rooms.find(holds);
    return { ...(bot ? { bot } : {}), ...(room ? { room } : {}) };
  }

  /** The same frames for as long as `signal` allows, with what was missed read again after a gap. `onRead` runs then.
   * They go on from `since`, where an earlier `read` ended, else from a new one. */
  async *frames(signal: AbortSignal, { since: read, onDrop, onRead }: { since?: string | undefined; onDrop?(inMs: number): void; onRead?(): void } = {}): AsyncGenerator<Frame> {
    const since = read ?? await this.read();
    for await (const { frame } of follow(this.client, { query: QUERY, since, signal, onDrop: (inMs) => onDrop?.(inMs) })) {
      if (frame.kind === "hello") {
        if (frame.resumed === false) {
          this.turns.gap();
          await this.read().catch(() => undefined);
        }
        onRead?.();
      } else this.note(frame);
      yield frame;
    }
  }

  note(frame: Frame): void {
    switch (frame.kind) {
      case "bot": {
        const known = this.bots.findIndex((bot) => bot.id === frame.bot.id);
        const bot = frame.tasksPartial && known >= 0 ? { ...frame.bot, tasks: whole(this.bots[known]!.tasks, frame.bot.tasks) } : frame.bot;
        if (known < 0) this.bots = [...this.bots, bot];
        else this.bots = this.bots.map((one, at) => (at === known ? bot : one));
        return;
      }
      case "group": {
        const known = this.rooms.some((room) => room.id === frame.group.id);
        this.rooms = known ? this.rooms.map((room) => (room.id === frame.group.id ? { ...room, ...frame.group } : room)) : [...this.rooms, frame.group];
        return;
      }
      case "bot.deleted": this.bots = this.bots.filter((bot) => bot.id !== frame.botId); return;
      case "thread.deleted": {
        const left = (one: Rec): Rec => (one.tasks?.some((task: Rec) => frame.threadIds?.includes(task.threadId)) ? { ...one, tasks: one.tasks.filter((task: Rec) => !frame.threadIds.includes(task.threadId)) } : one);
        this.bots = this.bots.map(left);
        this.rooms = this.rooms.map(left);
        return;
      }
      case "group.deleted": this.rooms = this.rooms.filter((room) => room.id !== frame.groupId); return;
      case "bots.order": this.bots = ordered(this.bots, frame.botIds); return;
      case "groups.order": this.rooms = ordered(this.rooms, frame.groupIds); return;
      case "sections": this.sections = frame.sections; return;
      case "config": if (Array.isArray(frame.heldBots)) this.held = new Set(frame.heldBots); return;
      case "bot.queued": this.queues = frame.queues; return;
      case "runtime": this.turns.note(frame.event as RuntimeEvent); return;
      case "message": case "message.patch": this.turns.saved(frame.threadId, frame.message); return;
      default:
    }
  }
}

/** A frame with only the threads that changed, among the ones already known. */
function whole(known: readonly Rec[] = [], changed: readonly Rec[] = []): Rec[] {
  const next = new Map(changed.map((task) => [task.threadId, task]));
  const kept = known.map((task) => {
    const newer = next.get(task.threadId);
    next.delete(task.threadId);
    return newer ?? task;
  });
  return [...next.values(), ...kept];
}

function ordered(records: readonly Rec[], ids: readonly string[]): Rec[] {
  const place = new Map(ids.map((id, at) => [id, at]));
  return [...records].sort((a, b) => (place.get(a.id) ?? Infinity) - (place.get(b.id) ?? Infinity));
}
