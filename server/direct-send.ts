import { admit, type AdmissionState } from "./admission.ts";
import type { RecoveryLimit } from "./limit-failover.ts";
import { refuseSpeech } from "./direct-speech.ts";
import type { ReplyTarget } from "./replies.ts";
// What a one-to-one send carries into acceptDirectSend (server/index.ts), and the receipt it answers with.
import type { FollowUp } from "../shared/follow-up.ts";
import type { ResolvedSender, SteerQueueReason } from "../shared/wire.ts";
import type { DataContext } from "./data-context.ts";
import type { Message, Store } from "./store.ts";
import type { UsageTrigger } from "./usage-ledger.ts";
import { newId, type ModelSelection, type SteerOutcome } from "./contracts.ts";
import { spokenLineFields } from "./live-call-record.ts";
import { cancelledChatFollowup, dispatchingBotFollowup, saveChatFollowup, settleChatFollowups, type FollowupPayload } from "./message-db.ts";
import { acceptedSendMatch, matchAcceptedSend } from "./send-idempotency.ts";
import { queueSteeredMessage, queuedSteeredMessage } from "./steer-queue.ts";

/** What came with the person's words for the bot to read, ahead of them in the turn. */
export interface DirectApp {
  context?: string;
  fromApp?: Message["fromApp"];
  pointed?: Message["pointed"];
  wordsFrom?: Message["wordsFrom"];
  /** A page from the person's browser came with what it says: the line is for the bot, never an answer to parked work. */
  attachedPage?: true;
  /** `context` is only the tab the person is on (its address and title): the line still counts as their own words. */
  onlyTab?: true;
}

export interface DirectSendInput {
  botId: string;
  threadId: string;
  text: string;
  sendId?: string;
  replyTo?: Message;
  sender?: ResolvedSender;
  trigger: UsageTrigger;
  /** Server-only revalidation of a remote call and its confirmed audience. */
  remoteSpeechAllowed?: () => boolean;
  remotePointAllowed?: () => boolean;
  via?: "call";
  callId?: string;
  dataContext?: DataContext;
  telegramReplyContext?: string;
  personPresent: boolean;
  app?: DirectApp;
  /** Sent while the bot works: steer into the running turn, queue after it, or restart it (shared/follow-up.ts). */
  followUp?: FollowUp;
  /** Bot ids the person picked from the @ list. */
  mentions?: string[];
  /** Slugs of the connected apps the person @-tagged: this message uses them first. */
  apps?: string[];
  /** The person let the teammates this message tags answer in this one-to-one chat themselves. */
  tagAnswers?: true;
  /** When it came in, before anything it waited for. */
  typedAt?: number;
  /** The sender is the team's Owner or an Admin, so a typed stop may end someone else's run. */
  admin?: boolean;
}

export type DirectSendReceipt =
  | { ok: true; threadId: string; message: Message; steered?: true }
  | { ok: true; queued: true; queueId: string; threadId: string; at?: number; reason?: SteerQueueReason; why?: string; blockedBy?: "images"; modification?: true };

/** A held queue is absent from pending chips, but a retry still owns its original receipt. */
export function pendingDirectSend(botId: string, threadId: string, sendId: string): { id: string; payload: FollowupPayload } | undefined {
  const queued = queuedSteeredMessage(botId, threadId, sendId);
  return queued ? { id: queued.id, payload: queued } : dispatchingBotFollowup(botId, threadId, sendId);
}

/** Only after the transcript holds the receipt. A leftover dispatching claim is recoverable without redelivery. */
export function settleRecordedSteers(ids: string[]): void {
  try { settleChatFollowups(ids, null); }
  catch (error) { console.warn("direct-send: could not retire recorded steers", error); }
}

/** Called inside the send sequencer, so a direct claim left without a receipt has no live sender. */
export function priorDirectSend(
  store: Pick<Store, "messagesFor" | "appendMessage"> & Partial<Pick<Store, "messageBySendId">>, input: DirectSendInput,
  why: (threadId: string, reason: SteerQueueReason | undefined) => string | undefined,
): DirectSendReceipt | undefined {
  const { botId, threadId, sendId, text, replyTo } = input;
  if (!sendId) return;
  if (cancelledChatFollowup("bot", botId, threadId, sendId)) {
    throw Object.assign(new Error("this queued sendId was cancelled; send a new message to try again"), { status: 409 });
  }
  const accepted = store.messageBySendId
    ? matchAcceptedSend(store.messageBySendId(threadId, sendId), text, replyTo?.id)
    : acceptedSendMatch(store.messagesFor(threadId), sendId, text, replyTo?.id);
  if (accepted.kind === "match") {
    const { message } = accepted;
    if (message.steered && !message.queueId) {
      const claim = dispatchingBotFollowup(botId, threadId, sendId);
      if (claim?.payload.directSteer && claim.payload.text === text && claim.payload.replyToId === replyTo?.id) {
        settleRecordedSteers([claim.id]);
      }
    }
    return { ok: true, threadId, message, ...(message.steered ? { steered: true } : {}) };
  }
  const pending = pendingDirectSend(botId, threadId, sendId);
  if (accepted.kind === "conflict" || (pending && (pending.payload.text !== text || pending.payload.replyToId !== replyTo?.id))) {
    throw Object.assign(new Error("sendId already belongs to another message"), { status: 409 });
  }
  if (!pending) return;
  const { id, payload } = pending;
  if (payload.directSteer) {
    const message = recordDirectSteer(store, threadId, payload);
    settleRecordedSteers([id]);
    return { ok: true, threadId, steered: true, message };
  }
  return {
    ok: true, threadId, queued: true, queueId: id, at: payload.queuedAt, reason: payload.reason, why: why(threadId, payload.reason),
    ...(payload.modification ? { modification: true } : {}),
    ...(payload.blockedBy === "images" ? { blockedBy: "images" } : {}),
  };
}

/** A direct steer must never be restored as pending, even if the host goes away before the adapter answers. */
export async function sendDirectSteer(input: DirectSendInput, send: () => Promise<SteerOutcome>) {
  const { botId, threadId, text, sender, replyTo, dataContext, telegramReplyContext, app, via, callId, typedAt = Date.now() } = input;
  const id = newId();
  const payload: FollowupPayload = {
    directSteer: true, text, sendId: input.sendId ?? id, sender, replyToId: replyTo?.id, dataContext, telegramReplyContext,
    fromApp: app?.fromApp, pointedRefs: app?.pointed, typedAt, ...spokenLineFields(via, callId),
  };
  saveChatFollowup({ id, kind: "bot", ownerId: botId, threadId, payload }, "dispatching");
  let outcome: SteerOutcome;
  try { outcome = await send(); }
  catch { outcome = "indeterminate"; }
  if (outcome !== "refused") return { id, payload, outcome };
  settleChatFollowups([id], null);
  return null;
}

export function recordDirectSteer(store: Pick<Store, "appendMessage">, threadId: string, payload: FollowupPayload, confirmed = false) {
  const { text, replyToId, sendId, sender, dataContext, telegramReplyContext, fromApp, pointedRefs, via, callId, typedAt } = payload;
  return store.appendMessage(threadId, {
    role: "user", kind: "text", text, replyToId, sendId, sender, steered: true,
    ...(!confirmed ? { steerUnconfirmed: true } : {}), ...spokenLineFields(via, callId),
    ...(dataContext ? { dataContext } : {}), ...(telegramReplyContext ? { telegramReplyContext } : {}), ...(fromApp ? { fromApp } : {}), ...(pointedRefs ? { pointed: pointedRefs } : {}), ...(typedAt !== undefined ? { typedAt } : {}),
  });
}

export class DirectSendRefused extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : "send refused");
    this.status = status;
    this.body = body;
  }
}

export type DirectLine = Pick<DirectSendInput, "botId" | "threadId" | "text" | "sendId" | "sender" | "via" | "callId" | "dataContext" | "telegramReplyContext" | "app" | "mentions" | "apps" | "tagAnswers" | "typedAt"> & {
  replyTo?: ReplyTarget;
  trigger?: UsageTrigger;
  userMessage?: Message;
  attemptedRecoveryModels?: readonly ModelSelection[];
  recoveryLimits?: RecoveryLimit[];
  onDispatch?: (accepted: boolean) => void;
};

interface DirectHost {
  state: AdmissionState;
  prompt(): string;
  why(threadId: string, reason: SteerQueueReason | undefined): string | undefined;
  start(botId: string, text: string, options: Omit<DirectLine, "botId" | "text" | "attemptedRecoveryModels"> & { attemptedRecoveryModels?: ModelSelection[]; allowRoomTurnElsewhere: true }): Promise<Message>;
}

export async function deliverDirect(host: DirectHost, line: DirectLine, immediate = false) {
  const { botId, threadId, text, replyTo, sendId, sender, trigger, via, callId, dataContext, telegramReplyContext, app, mentions, apps, tagAnswers, typedAt } = line;
  const decision = admit("direct", {}, host.state);
  if (decision.action === "queue") {
    if (line.attemptedRecoveryModels) throw new DirectSendRefused(409, { code: "recovery_busy", error: "Conversation busy" });
    if (immediate) refuseSpeech();
    const queued = queueSteeredMessage(botId, threadId, text, {
      replyToId: replyTo?.id,
      sendId,
      dataContext, telegramReplyContext, fromApp: app?.fromApp, pointedRefs: app?.pointed, wordsFrom: app?.wordsFrom, mentions, tagAnswers, typedAt,
      reason: decision.reason,
      prompt: host.prompt(),
      sender,
      trigger,
      via,
      callId,
      reaction: replyTo?.reactedWith,
    });
    return { ok: true as const, queued: true as const, queueId: queued.id, threadId, at: queued.queuedAt, reason: decision.reason, why: host.why(threadId, decision.reason) };
  }
  const message = await host.start(botId, text, { threadId, replyTo, sendId, sender, trigger, via, callId, dataContext, telegramReplyContext, app, mentions, apps, tagAnswers, ...(typedAt !== undefined ? { typedAt } : {}), onDispatch: line.onDispatch,
    ...(line.attemptedRecoveryModels ? { userMessage: line.userMessage, attemptedRecoveryModels: [...line.attemptedRecoveryModels], recoveryLimits: line.recoveryLimits } : {}), allowRoomTurnElsewhere: true });
  return { ok: true as const, threadId, message };
}

export function createDirectDelivery(host: Pick<DirectHost, "start" | "why"> & {
  atCapacity(botId: string, threadId: string): boolean;
  threadBusy(botId: string, threadId: string): boolean;
  groupTurn(botId: string, threadId: string): boolean;
  parksBehindCoordination(botId: string, threadId: string): boolean;
  prompt(line: DirectLine): string;
}) {
  function directDelivery(line: DirectLine, immediate = false) {
    const { botId, threadId } = line;
    return deliverDirect({
      state: {
        atCapacity: host.atCapacity(botId, threadId),
        threadBusy: host.threadBusy(botId, threadId),
        groupTurn: host.groupTurn(botId, threadId),
        parksBehindCoordination: host.parksBehindCoordination(botId, threadId),
      },
      start: host.start, why: host.why,
      prompt: () => host.prompt(line),
    }, line, immediate);
  }

  function startOrQueueDirectMessage(botId: string, threadId: string, text: string, replyTo?: ReplyTarget, sendId?: string, sender?: ResolvedSender, trigger?: UsageTrigger, via?: "call", callId?: string, dataContext?: DataContext, app?: DirectApp, mentions?: string[], apps?: string[], tagAnswers?: true, immediate = false, typedAt?: number) {
    return directDelivery({ botId, threadId, text, replyTo, sendId, sender, trigger, via, callId, dataContext, app, mentions, apps, tagAnswers, typedAt }, immediate);
  }
  return { directDelivery, startOrQueueDirectMessage };
}
