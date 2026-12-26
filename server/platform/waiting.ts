import { refuse } from "./actions.ts";

/** Longer than most answers take, so a place nearly always comes free in time; about as long as a person watches a chat. */
export const LONGEST_WAIT_MS = 2 * 60_000;
/** A routine, webhook or app event run that waited this long for a bot goes before the messages waiting there. */
export const RUN_FIRST_AFTER_MS = 5 * 60_000;
export const WAITING_PER_BOT = 50;
/** Room at a bot whose answers are slow or not known yet: enough for answers of half a minute. */
export const WAITING_PER_PLACE = 4;
export const WAITING_PER_USER = 5;
const TURNS_COUNTED = 20;
const LOOK_EVERY_MS = 250;

export interface WaitingMessage {
  run: string;
  /** The bot that is to answer: the message waits for one of its places. */
  bot: string;
  /** Whose message it is. */
  subject: string;
  /** The conversation it continues; none for a new one. */
  thread?: string;
  /** The session that sent it; none for the backend key. */
  session?: string;
  since: number;
  /** Whether everything that let it in still holds. */
  allowed(): boolean;
  /** Takes the place and starts the answer. False when nothing may start now: it keeps waiting. */
  start(): boolean;
  /** It never starts: `cancelled` by someone's act, `failed` after the longest wait. */
  end(status: "cancelled" | "failed"): void;
}

/** Messages that found no free place at their bot, held in memory only. The oldest goes first, but starting one of a
 * user's messages puts that user's others behind everyone who waits by then. The bot's own runs wait for the same places:
 * messages go before them, except that a run which waited RUN_FIRST_AFTER_MS and a message take turns. */
export function createWaitingLine({ placeFree, places, now, runWaited = () => 0, lookAtRuns = () => {} }: {
  /** Whether the bot would start a turn now, in `thread` or else in a new conversation. */
  placeFree(bot: string, thread?: string): boolean;
  /** How many conversations the bot works on at once. */
  places(bot: string): number;
  now(): number;
  /** For how long the bot's longest waiting run that could start now has waited; 0 when there is none. */
  runWaited?(bot: string): number;
  /** Has the scheduler look at once whether one of the runs that wait for a bot may start. */
  lookAtRuns?(): void;
}) {
  const waiting = new Map<string, WaitingMessage & { turn: number }>();
  /** How long each of a bot's last turns held its place. */
  const lastTurns = new Map<string, number[]>();
  /** Bots whose last free place went to a run while messages waited. */
  const messageNext = new Set<string>();
  let lastTurn = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const lineOf = (bot: string) => [...waiting.values()].filter(message => message.bot === bot);

  const startable = (bot: string) => ({ thread }: WaitingMessage) => !thread || placeFree(bot, thread);
  const runFirst = (bot: string, waited: number) => waited >= RUN_FIRST_AFTER_MS && !messageNext.has(bot);

  /** As many messages as the bot can start within the longest wait when it goes on answering as fast as it last did. */
  function roomAt(bot: string) {
    const times = lastTurns.get(bot) ?? [], took = times.reduce((sum, ms) => sum + ms, 0);
    const inTime = times.length ? places(bot) * LONGEST_WAIT_MS * times.length / took : 0;
    return Math.min(WAITING_PER_BOT, Math.max(WAITING_PER_PLACE * places(bot), Math.floor(inTime)));
  }

  function take(run: string): boolean {
    const bot = waiting.get(run)?.bot, taken = waiting.delete(run);
    if (bot !== undefined && !lineOf(bot).length) {
      messageNext.delete(bot);
      lookAtRuns();
    }
    if (!waiting.size) {
      clearInterval(timer);
      timer = undefined;
    }
    return taken;
  }

  function look(bot: string) {
    for (const message of lineOf(bot)) {
      const status = !message.allowed() ? "cancelled" : now() - message.since >= LONGEST_WAIT_MS ? "failed" : undefined;
      if (status && take(message.run)) message.end(status);
    }
    while (placeFree(bot)) {
      if (runFirst(bot, runWaited(bot))) return lookAtRuns();
      const next = lineOf(bot).sort((a, b) => a.turn - b.turn).find(startable(bot));
      messageNext.delete(bot);
      if (!next?.start()) return;
      take(next.run);
      for (const message of lineOf(bot)) if (message.subject === next.subject) message.turn = ++lastTurn;
    }
  }

  function lookAtAll() {
    for (const bot of new Set([...waiting.values()].map(message => message.bot))) {
      try { look(bot); } catch { console.error("Could not start a waiting platform message"); }
    }
  }

  return {
    /** Refuses a message that would wait behind too many others. Someone new waits behind one message of each person here,
     * however many those have sent. */
    assertRoom(bot: string, subject: string) {
      const line = lineOf(bot), own = line.filter(message => message.subject === subject).length;
      const ahead = own ? line.length : new Set(line.map(message => message.subject)).size;
      if (own >= WAITING_PER_USER || line.length >= WAITING_PER_BOT || ahead >= roomAt(bot)) refuse(429, "busy", { retryAfter: 10 });
    },
    /** Starts the message at once when a place is free and it is next; else it waits here for one. */
    add(message: WaitingMessage) {
      waiting.set(message.run, { ...message, turn: ++lastTurn });
      timer ??= setInterval(lookAtAll, LOOK_EVERY_MS).unref();
      look(message.bot);
    },
    /** A turn of the bot has ended that held a place for `ms`. */
    turnEnded(bot: string, ms: number) {
      lastTurns.set(bot, [...(lastTurns.get(bot) ?? []), ms].slice(-TURNS_COUNTED));
    },
    /** Whether a message gets the bot's next place before a run of the bot that waited for `ms`. */
    goesBefore: (bot: string, ms: number) => !runFirst(bot, ms) && placeFree(bot) &&
      lineOf(bot).some(message => message.allowed() && startable(bot)(message)),
    /** A run of the bot took one of its places. */
    runStarted(bot: string) {
      if (lineOf(bot).length) messageNext.add(bot);
    },
    has: (run: string) => waiting.has(run),
    /** Looks now instead of at the next turn: what may no longer start ends at once. */
    look: lookAtAll,
    /** Takes a message out of the line; false when it isn't in it. */
    take,
    endSession(session: string) {
      for (const message of waiting.values()) if (message.session === session && take(message.run)) message.end("cancelled");
    },
    close() {
      waiting.clear();
      clearInterval(timer);
      timer = undefined;
    },
  };
}
