import { conversationLanguage, serverLine } from "./server-lines.ts";
import { waitNoticeText } from "./wait-notice-text.ts";
import { redactParams } from "../shared/redact.ts";
import type { Notification } from "../shared/notification.ts";
import { buildNotification } from "./notify.ts";
import type { RoutineManager, RoutineRun } from "./routines.ts";
import type { BotRecord, Store } from "./store.ts";
import type { WaitManager, WaitManagerOptions, WaitSetBy } from "./waits.ts";

export interface WaitHostDeps {
  store: Pick<Store, "appendMessage" | "patchMessage" | "patchTask" | "messagesFor" | "bot">;
  /** A one-to-one chat this bot owns; a room is not one. */
  directChat(botId: string, threadId: string): boolean;
  threadBusy(botId: string, threadId: string): boolean;
  wrote(bot: BotRecord, threadId: string): void;
  notify(notification: Notification | null): void;
  enqueue(input: Parameters<RoutineManager["enqueueWebhook"]>[0]): { id: string };
  enqueueEvent?(automationId: string, event: unknown, botId: string): void;
  /** Whether a follow-up goes on in the conversation its wait was set in. Security invariant: on a team it does in one
   * the team can't read, one person's or two people's, since a conversation made for it would be the team's to read. */
  staysInChat(threadId: string): boolean;
  now?: () => number;
}

/** The chat a wait's follow-up run works in, never a room; null: it starts one of its own. */
export function waitRunChat(
  run: Pick<RoutineRun, "botId" | "resultsThreadId">,
  directChat: (botId: string, threadId: string) => boolean,
  staysInChat: (threadId: string) => boolean,
): string | null {
  if (!run.resultsThreadId || !staysInChat(run.resultsThreadId)) return null;
  return directChat(run.botId, run.resultsThreadId) ? run.resultsThreadId : null;
}

/** A wait continuation is proved by the turn's originating run and fired notice in the same bot's chat, never its prompt. */
export function waitContinuesHere(
  run: Pick<RoutineRun, "id" | "eventSource" | "triggerSource" | "botId" | "threadId" | "resultsThreadId" | "webhookId" | "deliveryId"> | null,
  botId: string,
  threadId: string,
  store: Pick<Store, "messagesFor">,
  originatingRunId: string | undefined,
): boolean {
  if (!run || !originatingRunId || run.id !== originatingRunId || run.eventSource !== "wait" || run.triggerSource !== "webhook" || run.botId !== botId
    || run.threadId !== threadId || run.resultsThreadId !== threadId || !run.deliveryId
    || run.webhookId !== `wait:${run.deliveryId}`) return false;
  return store.messagesFor(threadId).some((message) => message.wait?.status === "fired" && message.wait.id === run.deliveryId);
}

/** The wait a follow-up's line starts, recorded on that line: only for the turn its own run started. */
export function waitLineFields(
  run: Pick<RoutineRun, "id" | "eventSource" | "triggerSource" | "webhookId" | "deliveryId"> | null,
  originatingRunId: string | undefined,
): { waitId?: string } {
  return run && originatingRunId && run.id === originatingRunId && run.eventSource === "wait" && run.triggerSource === "webhook"
    && run.deliveryId && run.webhookId === `wait:${run.deliveryId}` ? { waitId: run.deliveryId } : {};
}

/**
 * Security invariant: whose turn sets a wait, from the harness's records only, so its follow-up is that person's work
 * and not an outside event's. A person's own request, in a turn no outside event drove, proves it; so
 * does the verified follow-up of a wait that carried it, which keeps what that wait had, however many waits deep. A
 * guest's turn, a routine's run, an outside event's run and a follow-up of any of them prove nothing.
 */
export function waitSetBy(turn: {
  personStarted: boolean; guest: boolean; outsideDriven: boolean;
  /** The run this conversation is working in now, and whether this turn is that wait's verified follow-up. */
  run: Pick<RoutineRun, "eventSource" | "waitSetBy"> | null; continuation: boolean;
  /** Only the Cloud's owner has spoken in this conversation: a routine made here would be theirs. */
  ownerOnly: () => boolean;
}): WaitSetBy | undefined {
  if (turn.guest || turn.outsideDriven) return undefined;
  if (turn.run) return turn.continuation && turn.run.eventSource === "wait" ? turn.run.waitSetBy : undefined;
  if (!turn.personStarted) return undefined;
  return turn.ownerOnly() ? "owner" : "person";
}

interface WaitRunOwner {
  automationRunId?: string;
  messageId?: string;
  stopped?: boolean;
  generations: ReadonlySet<string>;
}

export function waitTurnRunId(
  turn: { automationRunId?: string; cardContinuation?: boolean; computerSelectionContinuation?: boolean } | undefined,
  previous: Pick<WaitRunOwner, "automationRunId" | "messageId" | "stopped"> | undefined,
  requestMessageId: string | undefined,
): string | undefined {
  if (turn?.automationRunId) return turn.automationRunId;
  if (!(turn?.cardContinuation || turn?.computerSelectionContinuation) || !requestMessageId
    || previous?.stopped || previous?.messageId !== requestMessageId) return undefined;
  return previous.automationRunId;
}

export function waitContinuationCheck<T extends { botId: string; threadId: string; generation: string; externalRuntime?: unknown }>(
  capability: T,
  deps: {
    active: (capability: T) => boolean;
    request: (threadId: string) => WaitRunOwner | undefined;
    run: (threadId: string) => Parameters<typeof waitContinuesHere>[0];
    store: Pick<Store, "messagesFor">;
  },
): () => boolean {
  return () => {
    const request = deps.request(capability.threadId);
    return !capability.externalRuntime && deps.active(capability)
      && request?.stopped !== true && request?.generations.has(capability.generation) === true
      && waitContinuesHere(deps.run(capability.threadId), capability.botId, capability.threadId, deps.store, request.automationRunId);
  };
}

type CardStore = Pick<Store, "messagesFor" | "patchMessage">;

function settleWaitCard(store: CardStore, threadId: string, messageId: string, how: "fired" | "expired" | "cancelled"): void {
  const card = store.messagesFor(threadId).find((m) => m.id === messageId)?.card;
  if (!card?.waitRequest || card.waitRequest.settled) return;
  store.patchMessage(threadId, messageId, {
    card: { ...card, ...(how === "cancelled" ? { undone: true } : {}), waitRequest: { ...card.waitRequest, settled: how } },
  });
}

/** The card's Cancel: true once it stopped the wait. A wait that already ended settles its card instead, so Cancel goes. */
export function cancelWaitFromCard(
  waits: Pick<WaitManager, "cancel">,
  store: CardStore,
  card: { botId: string; threadId: string; messageId: string; waitId: string },
): boolean {
  if (waits.cancel(card.waitId, card.botId)) return true;
  settleWaitCard(store, card.threadId, card.messageId, "expired");
  return false;
}

export function createWaitHost(deps: WaitHostDeps): Pick<WaitManagerOptions, "sourceAlive" | "botBusy" | "post" | "followUp" | "showCard" | "settleCard"> {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  return {
    sourceAlive: (botId, threadId) => store.bot(botId) !== null && deps.directChat(botId, threadId),
    botBusy: (botId) => {
      const bot = store.bot(botId);
      return bot ? bot.busy === true : undefined;
    },
    post(wait, notice) {
      const bot = store.bot(wait.botId);
      if (!bot) return true;
      if (deps.threadBusy(wait.botId, wait.threadId)) return false;
      const posted = store.messagesFor(wait.threadId).some((m) => m.wait?.id === wait.id && m.wait.status === notice.status);
      if (posted) return true;
      const words = waitNoticeText(wait, notice);
      store.appendMessage(wait.threadId, { role: "bot", kind: "text", text: notice.text, textCode: words?.key, textParams: words?.params && redactParams(words.params, wait.botId), wait: { id: wait.id, status: notice.status } });
      store.patchTask(wait.botId, wait.threadId, { unread: true });
      deps.wrote(bot, wait.threadId);
      if (notice.status === "fired") deps.notify(buildNotification("wait", bot, wait.threadId, notice.text, { avatarUrl: bot.avatarUrl }));
      return true;
    },
    followUp(wait) {
      if (wait.automationId) {
        if (!deps.enqueueEvent) throw new Error("Event automations are unavailable");
        return deps.enqueueEvent(wait.automationId, { id: `wait:${wait.id}`, type: "wait.fired", data: { waitId: wait.id, label: wait.label, condition: { ...wait.condition }, result: wait.ending?.text ?? null } }, wait.botId);
      }
      deps.enqueue({
        webhookId: `wait:${wait.id}`,
        webhookName: wait.label,
        prompt: `[Wait finished: ${wait.label}] ${wait.followUp ?? "run the saved automation"}`,
        botId: wait.botId,
        runOn: "maus",
        deliveryId: wait.id,
        receivedAt: now(),
        eventSource: "wait",
        ...(wait.setBy ? { waitSetBy: wait.setBy } : {}),
        ...(wait.lends ? { waitLends: true } : {}),
        ...(wait.tenant ? { waitTenant: wait.tenant } : {}),
        ...(deps.staysInChat(wait.threadId) ? { resultsThreadId: wait.threadId } : {}),
      });
    },
    showCard(wait) {
      const bot = store.bot(wait.botId);
      if (!bot) return undefined;
      const action = wait.followUp ?? serverLine(conversationLanguage(wait.threadId), "server.routines.card.savedAction");
      const message = store.appendMessage(wait.threadId, {
        role: "bot",
        kind: "options",
        card: {
          title: `Waiting: ${wait.label}`,
          subtitle: `Then ${bot.name} will: ${action}`,
          options: [],
          answered: "allow",
          dismissed: true,
          autoApplied: true,
          requestId: wait.id,
          tool: "wait_until",
          waitRequest: { waitId: wait.id, label: wait.label, followUp: action },
        },
      });
      return message.id;
    },
    settleCard(wait, how) {
      if (wait.cardMessageId) settleWaitCard(store, wait.threadId, wait.cardMessageId, how);
    },
  };
}
