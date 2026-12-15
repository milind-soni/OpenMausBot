// A conversation's turn ended with a card still open: it rests on the person, on every surface, until the card settles.
// The state follows the card rows, so every way a card opens or closes (saved, declined, replaced, stopped, answered in
// the chat, a restart, another branch) reads the same. A card a person isn't looking at reaches them by notification,
// and a turn that ends resting on them says so instead of "finished".
import { openPersonWait, personWait, personWrote, restingOnPerson, type PersonWait } from "../../shared/person-wait.ts";
import { isHandoff } from "../../shared/sign-in-request.ts";
import type { Notification } from "../../shared/notification.ts";
import { NEEDS_YOU_WINDOW_MS } from "../../shared/today.ts";
import { buildNotification } from "../notify.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { BotRecord, Message, Store } from "../store.ts";

export interface PersonWaitsDeps {
  store: Pick<Store, "activePath" | "bot" | "botByThread" | "groups" | "groupByThread" | "groupTaskByThread" | "patchGroupTask" | "setTaskActivity" | "taskByThread" | "onChange">;
  notify(notification: Notification | null): void;
  /** The conversations that may hold an open card asked since then. */
  threadsWithCards(since: number): readonly string[];
  recentBlockerThreads?(since: number): readonly string[];
  now?: () => number;
  /** A card left open in handed-off work: the conversation that handed it on links to it. */
  waitingElsewhere?(threadId: string, wait: PersonWait, asker: BotRecord): void;
  /** That card no longer waits on the person. */
  waitSettled?(threadId: string, cardMessageId: string): void;
  /** That card waits on the person again. */
  waitResumed?(threadId: string, cardMessageId: string): void;
  /** A person's message here still waits on its AI's sign-in: that waiting-on-you is not a card's to clear. */
  heldElsewhere?(threadId: string): boolean;
  /** This routine's human blocker is still unresolved: a later report that asks nothing does not hide it. */
  stillBlocked?(routineId: string, messageId: string): boolean;
  /** When that blocker is still open, when it was last seen. */
  blockerSeen?(routineId: string, messageId: string): number | undefined;
}

const NOTIFIED_ELSEWHERE: ReadonlySet<PersonWait["kind"]> = new Set(["question", "approval"]);
const CARD_ROWS: ReadonlySet<Message["kind"]> = new Set(["secret", "signin", "connector", "options"]);

/** A routine's report that ended on a NEEDS INPUT question (automation-reports.ts) asks the person in words, not on a card. */
const routineReport = (row: Message): boolean =>
  row.role === "bot" && row.kind === "text" && row.automation !== undefined && row.automation.copyOf === undefined;
const routineAsk = (row: Message): boolean => routineReport(row) && row.automation?.needsYou === true;

/** A report from before `AutomationLine.question` ended on its question: its last paragraph says what was asked. */
const lastParagraph = (text: string): string => text.trim().split(/\n\s*\n/).at(-1)!.trim();

/** The newest routine question on this branch the person has not written past since `since`: it rests on them as a card
 * would, so its chat shows under Needs you instead of among the chats to review. A later report from the same routine
 * that asks nothing settles it, unless `stillBlocked` says that routine's human blocker is still open. An open blocker
 * stays by `lastSeen`, not by the time of its first post. */
export function restingRoutineAsk(path: readonly Message[], since: number, stillBlocked?: PersonWaitsDeps["stillBlocked"], lastSeen?: PersonWaitsDeps["blockerSeen"]): PersonWait | undefined {
  const settled = new Set<string>();
  let pastPerson = false;
  let pastCutoff = false;
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const row = path[index]!;
    if (personWrote(row)) pastPerson = true;
    if (row.at < since) pastCutoff = true;
    if (!stillBlocked && (pastPerson || pastCutoff)) return undefined;
    const line = row.automation;
    if (!line || !routineReport(row)) continue;
    if (routineAsk(row) && stillBlocked?.(line.routineId, row.id)) {
      const seen = lastSeen?.(line.routineId, row.id);
      if (seen === undefined || seen >= since) return { kind: "question", messageId: row.id, at: seen ?? Math.max(row.at, since + 1), label: line.question ?? lastParagraph(row.text ?? "") };
      continue;
    }
    if (pastPerson || pastCutoff) continue;
    if (!routineAsk(row)) settled.add(line.routineId);
    else if (!settled.has(line.routineId)) return { kind: "question", messageId: row.id, at: row.at, label: line.question ?? lastParagraph(row.text ?? "") };
  }
  return undefined;
}

export function createPersonWaits(deps: PersonWaitsDeps) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const resting = new Map<string, PersonWait>();
  const withCards = new Set<string>();
  const ownedActivity = new Set<string>();

  const askerOf = (threadId: string, wait: Pick<PersonWait, "botId">): BotRecord | null => (wait.botId ? store.bot(wait.botId) : null) ?? store.botByThread(threadId);

  const pastWindow = (wait: PersonWait): boolean => now() - wait.at >= NEEDS_YOU_WINDOW_MS;

  /** What this conversation rests on: a card older than the Needs you window has been left, and no longer asks. */
  const restsOn = (threadId: string): PersonWait | undefined => {
    const owner = store.botByThread(threadId);
    if (owner && store.taskByThread(owner.id, threadId)?.closedBy) return undefined;
    const group = store.groupByThread(threadId);
    if (group && store.groupTaskByThread(group.id, threadId)?.closedBy) return undefined;
    const path = store.activePath(threadId);
    const card = restingOnPerson(path, Boolean(group));
    const since = now() - NEEDS_YOU_WINDOW_MS;
    const hasRecentBlocker = deps.recentBlockerThreads?.(since).includes(threadId);
    const ask = restingRoutineAsk(path, since, hasRecentBlocker ? deps.stillBlocked : undefined, deps.blockerSeen);
    const wait = card && !pastWindow(card) ? card : undefined;
    return wait && (!ask || wait.at >= ask.at) ? wait : ask;
  };

  function show(threadId: string, wait: PersonWait | undefined, endedWait = false): void {
    const group = store.groupByThread(threadId);
    if (group) {
      const task = store.groupTaskByThread(group.id, threadId);
      if (task && Boolean(task.activity) !== Boolean(wait)) store.patchGroupTask(group.id, threadId, { activity: wait ? "waiting-on-you" : null });
      return;
    }
    const bot = store.botByThread(threadId);
    const task = bot ? store.taskByThread(bot.id, threadId) : null;
    if (!bot || !task || task.busy) return;
    if (wait && (task.activity ?? "idle") === "idle") {
      store.setTaskActivity(bot.id, threadId, "waiting-on-you", true);
      ownedActivity.add(threadId);
    } else if (!wait && endedWait && task.activity === "waiting-on-you" && ownedActivity.has(threadId)) {
      store.setTaskActivity(bot.id, threadId, "idle");
      ownedActivity.delete(threadId);
    }
  }

  function refresh(threadId: string): void {
    const wait = restsOn(threadId);
    const before = resting.get(threadId);
    if (wait) resting.set(threadId, wait);
    else resting.delete(threadId);
    if (before && before.messageId !== wait?.messageId) deps.waitSettled?.(threadId, before.messageId);
    if (wait && wait.messageId !== before?.messageId) deps.waitResumed?.(threadId, wait.messageId);
    show(threadId, wait, Boolean(before) && !wait);
  }

  function announce(threadId: string, messageId: string): void {
    const message = store.activePath(threadId).find((row) => row.id === messageId);
    const wait = message && personWait(message);
    if (!wait || NOTIFIED_ELSEWHERE.has(wait.kind)) return;
    const asker = askerOf(threadId, wait);
    if (asker && resting.get(threadId)?.messageId === wait.messageId) deps.waitingElsewhere?.(threadId, wait, asker);
    const detail = message.secret ? message.secret.reason ?? message.secret.description
      : message.signIn ? message.signIn.instruction || (message.signIn.reason ?? serverLine(conversationLanguage(threadId), "server.notify.openToSignIn", { site: wait.label }))
        : message.connector?.description ?? wait.label;
    deps.notify(cardNotification(threadId, wait, detail));
  }

  const handoffOf = (threadId: string, wait: PersonWait): boolean =>
    isHandoff(store.activePath(threadId).find((row) => row.id === wait.messageId)?.signIn);

  function cardNotification(threadId: string, wait: PersonWait, detail: string): Notification | null {
    const bot = askerOf(threadId, wait);
    if (!bot) return null;
    const group = store.groupByThread(threadId);
    const extra = { avatarUrl: bot.avatarUrl, ...(group ? { group: { id: group.id, name: group.name } } : {}) };
    const target = { ...bot, threadId };
    switch (wait.kind) {
      case "password": return buildNotification("secret", target, threadId, detail, { ...extra, label: wait.label });
      case "sign-in": return buildNotification("sign-in", target, threadId, detail, { ...extra, ...(handoffOf(threadId, wait) ? { handoff: true } : { site: wait.label }) });
      case "connect": return buildNotification("sign-in", target, threadId, detail, { ...extra, app: wait.label });
      case "question": return buildNotification("question", target, threadId, detail, extra);
      default: return buildNotification("approval", target, threadId, detail, extra);
    }
  }

  store.onChange((change) => {
    if (change.type === "message" || change.type === "message.patch") {
      if (change.type === "message" && routineAsk(change.message)) {
        withCards.add(change.threadId);
        refresh(change.threadId);
        return;
      }
      if (!CARD_ROWS.has(change.message.kind)) {
        const botSettled = change.type === "message" && change.message.role === "bot"
          && (change.message.kind === "text" || (change.message.kind === "digest" && change.message.turnSucceeded === true));
        if (withCards.has(change.threadId) && (routineReport(change.message) || (change.type === "message" && personWrote(change.message)) || botSettled)) refresh(change.threadId);
        return;
      }
      withCards.add(change.threadId);
      refresh(change.threadId);
      // A proposal applied at once (Full access) settles in the same tick it is added: only one left open asks.
      if (change.type === "message") setImmediate(() => announce(change.threadId, change.message.id));
    } else if (change.type === "thread") {
      if (withCards.has(change.threadId)) refresh(change.threadId);
    } else if (change.type === "thread.deleted") {
      withCards.delete(change.threadId);
      resting.delete(change.threadId);
      ownedActivity.delete(change.threadId);
    } else if (change.type === "bot") {
      if (change.closedByChanged && change.threadId && withCards.has(change.threadId)) {
        refresh(change.threadId);
      }
      for (const [threadId, wait] of resting) {
        if (!store.taskByThread(change.botId, threadId)) continue;
        if (pastWindow(wait)) refresh(threadId);
        else show(threadId, wait);
      }
    } else if (change.type === "group") {
      const group = store.groups.find((one) => one.id === change.groupId);
      if (group) {
        for (const task of group.tasks ?? []) if (withCards.has(task.threadId)) refresh(task.threadId);
      }
    }
  });

  return {
    /** Nothing is running after a restart: what rested on the person still does. Which waiting-on-you is a card's is read
     * from the saved cards and sign-in waits, not from memory: a card still open owns it, so answering it clears it, and
     * one with no open card and no sign-in wait behind it is stale and clears now. */
    boot(): void {
      for (const group of store.groups) for (const task of group.tasks ?? []) if (task.activity) store.patchGroupTask(group.id, task.threadId, { activity: null });
      const since = now() - NEEDS_YOU_WINDOW_MS;
      for (const threadId of new Set([...deps.threadsWithCards(since), ...(deps.recentBlockerThreads?.(since) ?? [])])) {
        withCards.add(threadId);
        refresh(threadId);
        const bot = store.botByThread(threadId);
        const task = bot ? store.taskByThread(bot.id, threadId) : null;
        if (!bot || !task || task.busy || task.activity !== "waiting-on-you") continue;
        if (deps.heldElsewhere?.(threadId)) ownedActivity.delete(threadId);
        else if (resting.has(threadId)) ownedActivity.add(threadId);
        else store.setTaskActivity(bot.id, threadId, "idle");
      }
    },
    /** Every conversation resting on the person, newest first, by its card's kind: what an inbox lists beside the questions
     * and approvals a running turn waits on. */
    waiting(): Array<PersonWait & { threadId: string; botId: string }> {
      return [...resting].flatMap(([threadId, wait]) => {
        const bot = pastWindow(wait) ? null : askerOf(threadId, wait);
        return bot ? [{ ...wait, threadId, botId: bot.id }] : [];
      }).sort((a, b) => b.at - a.at);
    },
    /** What this conversation waits on the person for, a running turn's approval included. */
    open: (threadId: string): PersonWait | undefined => openPersonWait(store.activePath(threadId)),
    /** At a turn's end: whether it rests on the person, so it isn't news that it finished. Asked again in a turn the person
     * spoke into, the reminder carries the bot's reply. */
    atTurnEnd(threadId: string, reply: string): boolean {
      const wait = restsOn(threadId);
      if (!wait) return false;
      const path = store.activePath(threadId);
      const card = path.findIndex((row) => row.id === wait.messageId);
      const spokenSince = path.slice(card + 1).some((row) => row.role === "user" && !row.peerAsk && !row.relayed);
      if (spokenSince) deps.notify(cardNotification(threadId, wait, reply || wait.label));
      return true;
    },
  };
}

export type PersonWaits = ReturnType<typeof createPersonWaits>;
