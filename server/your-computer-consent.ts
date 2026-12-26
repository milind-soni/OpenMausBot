// Asking before a bot uses the person's own computer. When a turn reaches this computer without the person having
// picked it as the place, its first screen call waits on one plain card, Allow once or Deny, at every approval level
// except Full access, which is the person's grant to act without asking. The answer covers that turn
// only. Pending asks live in memory; a card left by a previous run is closed.
import { newId } from "./contracts.ts";
import { optionCardsForTools } from "./message-db.ts";
import { buildNotification, type Notification } from "./notify.ts";
import type { BotRecord, Store } from "./store.ts";
import type { TurnOwner } from "./turn-resources.ts";
import { turnRequestSettled, turnWaitsOnPerson } from "./waiting-on-person.ts";
import {
  cleanAppName,
  cleanSiteName,
  YOUR_COMPUTER_TOOL,
  yourComputerQuestion,
  yourComputerText,
  type YourComputerCall,
} from "../shared/your-computer.ts";

export interface YourComputerBus {
  store: Store;
  notify?: (notification: Notification | null) => void;
}

export const YOUR_COMPUTER_WAITING =
  "OpenMausBot is asking the person whether you may use their own computer, and they have not answered yet, so this call was NOT performed and nothing happened on their screen. Do not ask them again in chat: the question is already in front of them. To keep waiting, take a screenshot (each call waits up to 45 seconds); meanwhile you may work on anything that does not need their computer.";

/** The claim fails with this, so the turn is told why without a failed-turn row: the person chose, nothing broke. */
export const YOUR_COMPUTER_DECLINED =
  "the person said no to using their own computer. Finish without it: use your own browser, a cloud computer or a connected app, or give them the links to do it themselves";
const YOUR_COMPUTER_ENDED = "the request ended before the person answered whether you may use their computer";

export class YourComputerDeclined extends Error {
  readonly declined = true;
  constructor(message: string) {
    super(message);
    this.name = "YourComputerDeclined";
  }
}

interface Pending {
  threadId: string;
  generation: string;
  messageId: string;
  botId?: string;
  store: Store;
  resolve: (allowed: boolean, why?: string) => void;
}

const pending = new Map<string, Pending>();
/** How many screen calls of each turn wait at the gate now. */
const waitingCalls = new Map<string, number>();
const turnKey = (turn: Pick<TurnOwner, "threadId" | "generation">) => `${turn.threadId}:${turn.generation}`;

/** A screen call of this turn waits at the gate until the returned function is called. The turn waits on the person only
 * while one does: a call that returns unanswered lets the bot work on something else, with the card still open. */
export function yourComputerCallWaits(turn: Pick<TurnOwner, "threadId" | "generation">): () => void {
  const key = turnKey(turn);
  const open = () => [...pending].filter(([, entry]) => turnKey(entry) === key);
  waitingCalls.set(key, (waitingCalls.get(key) ?? 0) + 1);
  for (const [requestId, { store, botId }] of open()) if (botId) turnWaitsOnPerson(store, botId, turn.threadId, requestId);
  return () => {
    const left = (waitingCalls.get(key) ?? 1) - 1;
    if (left > 0) { waitingCalls.set(key, left); return; }
    waitingCalls.delete(key);
    for (const [requestId, { store, botId }] of open()) if (botId) turnRequestSettled(store, botId, turn.threadId, requestId);
  };
}

/** The cleaned call a computer-control request carries in its query, or nothing. */
export function yourComputerCallFrom(query: URLSearchParams): YourComputerCall | undefined {
  const app = cleanAppName(query.get("app"));
  const site = cleanSiteName(query.get("site"));
  if (query.get("files") === "1") return { files: true };
  return app || site ? { ...(app ? { app } : {}), ...(site ? { site } : {}) } : undefined;
}

function settle(requestId: string, entry: Pending, answer: "allow" | "deny", source: "user" | "system"): void {
  const card = entry.store.messagesFor(entry.threadId).find((message) => message.id === entry.messageId)?.card;
  if (card && !card.answered) {
    entry.store.patchMessage(entry.threadId, entry.messageId, { card: { ...card, answered: answer, dismissed: source !== "user" } });
  }
  if (entry.botId) turnRequestSettled(entry.store, entry.botId, entry.threadId, requestId);
}

/** Resolves when the person allows; rejects with YourComputerDeclined when they deny or the request ends first. */
export function askToUseYourComputer(
  bus: YourComputerBus,
  bot: Pick<BotRecord, "id" | "name" | "color" | "avatarUrl" | "notifications"> | undefined,
  owner: TurnOwner,
  call?: YourComputerCall,
): Promise<void> {
  const { store } = bus;
  const { key, params } = yourComputerQuestion(call);
  const title = yourComputerText(key, params);
  const name = bot?.name ?? "The bot";
  const room = store.groupByThread(owner.threadId);
  const requestId = newId();
  return new Promise<void>((resolve, reject) => {
    // The card exists before the entry, so an answer or a cancellation can always settle it.
    const message = store.appendMessage(owner.threadId, {
      role: "bot",
      kind: "options",
      ...(room && bot ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}),
      card: {
        title,
        subtitle: yourComputerText("approval.yourComputer.detail", { name }),
        options: ["Allow once", "Deny"],
        requestId,
        requestType: "permission",
        tool: YOUR_COMPUTER_TOOL,
        yourComputer: call?.files ? { files: true } : call ? { ...(call.app ? { app: call.app } : {}), ...(call.site ? { site: call.site } : {}) } : {},
      },
    });
    pending.set(requestId, {
      threadId: owner.threadId, generation: owner.generation, messageId: message.id, botId: bot?.id, store,
      resolve: (allowed, why) => (allowed ? resolve() : reject(new YourComputerDeclined(why ?? YOUR_COMPUTER_DECLINED))),
    });
    if (bot) {
      if (waitingCalls.has(turnKey(owner))) turnWaitsOnPerson(store, bot.id, owner.threadId, requestId);
      bus.notify?.(buildNotification("approval", bot, owner.threadId, title, {
        ...(!owner.routine ? { denial: { threadId: owner.threadId, requestId, messageId: message.id } } : {}),
        avatarUrl: bot.avatarUrl, ...(room && !room.dm ? { group: { id: room.id, name: room.name } } : {}),
      }));
    }
  });
}

export function yourComputerAskMessage(threadId: string, requestId: string): string | undefined {
  const entry = pending.get(requestId);
  return entry?.threadId === threadId ? entry.messageId : undefined;
}

/** True when it settled one of these asks; call before handing an answer to the engine. */
export function resolveYourComputerAsk(requestId: string, behavior: string | undefined): boolean {
  const entry = pending.get(requestId);
  if (!entry) return false;
  pending.delete(requestId);
  const allowed = behavior === "allow";
  settle(requestId, entry, allowed ? "allow" : "deny", "user");
  entry.resolve(allowed);
  return true;
}

/** Closes what a request left open: every ask in the thread, or only its own generation's. */
export function cancelYourComputerAsks(threadId: string, generation?: string): void {
  for (const [requestId, entry] of pending) {
    if (entry.threadId !== threadId || (generation !== undefined && entry.generation !== generation)) continue;
    pending.delete(requestId);
    settle(requestId, entry, "deny", "system");
    entry.resolve(false, YOUR_COMPUTER_ENDED);
  }
}

/** What the screen call is told while the person has not answered this generation's ask. */
export function yourComputerWaiting(threadId: string, generation: string): string | undefined {
  for (const entry of pending.values()) if (entry.threadId === threadId && entry.generation === generation) return YOUR_COMPUTER_WAITING;
  return undefined;
}

/** Asks live in memory only: a card a previous run left open can never be answered, so it is closed at startup. */
export function dismissStaleYourComputerCards(store: Store): number {
  let dismissed = 0;
  for (const { threadId, messageId } of optionCardsForTools([YOUR_COMPUTER_TOOL])) {
    const card = store.messagesFor(threadId).find((message) => message.id === messageId)?.card;
    if (!card?.requestId || card.answered || card.dismissed || pending.has(card.requestId)) continue;
    if (store.patchMessage(threadId, messageId, { card: { ...card, answered: "deny", dismissed: true } })) dismissed += 1;
  }
  return dismissed;
}

/**
 * Asks before waiting for this computer, and once more after the wait if the turn dropped below Full access while
 * it waited, so a thread switched to Ask mid-wait never gets the screen without a card. In that rare case the host
 * stays held while the person answers; a Deny fails the claim and no screen call runs.
 */
export async function claimWithYourComputerConsent(askNow: () => boolean, ask: () => Promise<void>, bind: () => Promise<void>): Promise<void> {
  const askedFirst = askNow();
  if (askedFirst) await ask();
  await bind();
  if (!askedFirst && askNow()) await ask();
}
