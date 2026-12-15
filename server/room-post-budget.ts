import type { GroupRecord, Store } from "./store.ts";

export interface RoomPostRecord {
  botId: string;
  text: string;
  at: number;
  scheduled?: boolean;
}

export interface RoomPostBudget {
  posts: RoomPostRecord[];
  trippedAt?: number;
}

export type RoomPostRefusal = "duplicate" | "ring" | "breaker" | "sender-rate" | "escalate";

export type RoomPostDecision =
  | { allowed: true; budget: RoomPostBudget }
  | { allowed: false; refusal: RoomPostRefusal; message: string; budget: RoomPostBudget };

export interface RoomPostAttempt {
  botId: string;
  botName: string;
  text: string;
  now: number;
  lastHumanAt?: number;
  /** From a run its own schedule started: no other bot's post can set it off, so it neither counts toward nor meets the unanswered limit. */
  scheduled?: boolean;
}

const SENDER_WINDOW_MS = 60_000;
const SENDER_MAX = 10;
const DUPLICATE_WINDOW_MS = 60_000;
const RING_WINDOW_MS = 120_000;
const BREAKER_COOLDOWN_MS = 5 * 60_000;
const ESCALATE_WINDOW_MS = 5 * 60_000;
const ESCALATE_MAX = 2;
const RETENTION_MS = Math.max(SENDER_WINDOW_MS, DUPLICATE_WINDOW_MS, RING_WINDOW_MS, ESCALATE_WINDOW_MS);

/**
 * Read fresh every time, in the current thread and every post's own thread active within the window, since a person may answer a post there.
 * A line stamped via the HTTP API does not count, so a bot cannot re-arm the ceiling it just spent; nor does a thread a scheduled run opened with its prompt.
 */
export function lastHumanRoomMessageAt(
  store: Pick<Store, "groupTasks" | "messagesFor">,
  group: Pick<GroupRecord, "id" | "threadId">,
  now: number,
): number | undefined {
  const recent = store.groupTasks(group.id).filter((task) => now - (task.updatedAt ?? task.createdAt) < ESCALATE_WINDOW_MS);
  let latest: number | undefined;
  for (const threadId of new Set([group.threadId, ...recent.map((task) => task.threadId)])) {
    const messages = store.messagesFor(threadId);
    if (threadId !== group.threadId && messages[0]?.peerPost === undefined) continue;
    const human = messages.findLast((message) => message.role === "user" && message.kind === "text" && !message.via);
    if (human && (latest === undefined || human.at > latest)) latest = human.at;
  }
  return latest;
}

export function emptyRoomPostBudget(): RoomPostBudget {
  return { posts: [] };
}

function recentSenders(posts: RoomPostRecord[], now: number): string[] {
  return posts.filter((post) => now - post.at < RING_WINDOW_MS).map((post) => post.botId);
}

function closesRing(senders: string[], candidate: string): boolean {
  const tail = [...senders.slice(-3), candidate];
  if (tail.length < 4) return false;
  const [first, second, third, last] = tail;
  return first === last && new Set([first, second, third]).size === 3;
}

/** Refusals are never recorded: counting them would let a blocked bot deepen its own block. */
export function decideRoomPost(budget: RoomPostBudget, attempt: RoomPostAttempt): RoomPostDecision {
  const { botId, botName, text, now, lastHumanAt, scheduled } = attempt;
  const posts = budget.posts.filter((post) => now - post.at < RETENTION_MS);
  const tripped = budget.trippedAt !== undefined && now - budget.trippedAt < BREAKER_COOLDOWN_MS
    ? budget.trippedAt
    : undefined;
  const kept: RoomPostBudget = tripped === undefined ? { posts } : { posts, trippedAt: tripped };
  const refuse = (refusal: RoomPostRefusal, message: string, next = kept): RoomPostDecision => ({
    allowed: false,
    refusal,
    message,
    budget: next,
  });

  if (tripped !== undefined) {
    return refuse(
      "breaker",
      "Posting into this room is closed: its bots were answering each other in a loop. Do not call post_to_room again for this room — say what you wanted to post in your own reply, where the user will read it.",
    );
  }
  const duplicate = posts.some(
    (post) => post.botId === botId && post.text === text && now - post.at < DUPLICATE_WINDOW_MS,
  );
  if (duplicate) {
    return refuse(
      "duplicate",
      "You already posted that exact message in this room a moment ago, and it is still there. Do not post it again; treat it as delivered and move on.",
    );
  }
  if (closesRing(recentSenders(posts, now), botId)) {
    return refuse(
      "ring",
      `Posting into this room is now closed: ${botName} is completing a loop the room's bots have been passing between themselves. Do not retry, and do not post to another room instead — tell the user what is going round and let them decide.`,
      { posts, trippedAt: now },
    );
  }
  const bySender = posts.filter((post) => post.botId === botId && now - post.at < SENDER_WINDOW_MS).length;
  if (bySender >= SENDER_MAX) {
    return refuse(
      "sender-rate",
      `You have posted ${SENDER_MAX} times in this room in the last minute, which is the limit. Do not retry this call — finish your turn and say anything further to the user directly.`,
    );
  }
  const unanswered = posts.filter(
    (post) => !post.scheduled && now - post.at < ESCALATE_WINDOW_MS && (lastHumanAt === undefined || post.at > lastHumanAt),
  ).length;
  if (!scheduled && unanswered >= ESCALATE_MAX) {
    return refuse(
      "escalate",
      `This room has already taken ${unanswered} bot posts that nobody has answered, which is as far as bots go without a person. Stop posting and ask the user what they want said in the room — tell them that anything they write in the room themselves re-opens it, and that it also re-opens by itself after a few minutes. Do not retry this call.`,
    );
  }
  return { allowed: true, budget: { posts: [...posts, { botId, text, at: now, ...(scheduled ? { scheduled } : {}) }] } };
}
