// Who answers a bot's question. At Full access a question asked with an ask tool in work handed on that the
// person started is not put to them: the bot takes its default, or hands a real choice to its requester.
// Otherwise a question waits for the person, and an answer counts wherever it is given, also when their Chief or another
// bot passes it on to the bot that asks, naming the question it answers. What the bot that handed work on sends to the
// thread that work runs in goes into that work: it answers the question the work waits on, or reaches its running turn.
// A Chief may also answer, for the person, a question a teammate it manages puts to them in a thread the Chief did not open.
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { SteerOutcome } from "../contracts.ts";
import type { HandoffView } from "../coordinator.ts";
import { peerDeliveryReceipt, type PeerDeliveryReceipt } from "../peer-delivery.ts";
import { escapeNotes } from "../peer-provenance.ts";
import { AUTHORITY } from "../provenance-label.ts";
import { composeAddition } from "../runtime/envelope.ts";
import { personOnly, withDefault } from "../runtime/questions.ts";
import type { Answerer } from "../runtime/types.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { answerableInWords } from "./ask-cards.ts";
import { sentRow } from "./handoff-sent.ts";

export interface QuestionRoutingDeps {
  store: Pick<Store, "bot" | "tasks" | "messagesFor" | "patchMessage" | "appendMessage" | "taskByThread">;
  active(): HandoffView[];
  node(id: string): HandoffView | undefined;
  parkedFor(botId: string): HandoffView[];
  answerNode(id: string, text: string, by: Answerer): boolean;
  /** The bot's turn in `threadId` waits on this card's live request. */
  live(threadId: string, requestId: string): boolean;
  /** Some question in `threadId` is live: `live` is false for every request of a thread that has none. */
  hasLive(threadId: string): boolean;
  /** The bot's work in `threadId` was started by an outside event or runs with no person behind it. */
  unattended(botId: string, threadId: string): boolean;
  /** Answers the live question request a turn waits on; true when the turn took the answer. */
  answerLive(threadId: string, requestId: string, text: string): Promise<boolean>;
  /** The open sign-in cards this work waits on were answered elsewhere: they settle, and the place goes back to its bot. */
  settleSignIns(node: HandoffView): void;
  /** The work runs in one person's private chat and its requester's chat is not that one: its questions stay theirs. */
  keptPrivate(node: HandoffView, requester: HandoffView): boolean;
  /** Hands `text` to the turn running in `threadId`, with the driver's delivery outcome. */
  steer(threadId: string, text: string): Promise<SteerOutcome>;
  amendQueued(id: string, text: string, beforeSave?: () => void): boolean;
  canRecordAmendment(id: string, text: string): boolean;
  recordLiveAmendment(id: string, text: string): boolean;
  /** Work the sender's conversation carries may reach this thread: confined work reaches only what is confined already. */
  mayReach(fromThreadId: string, toThreadId: string): boolean;
  /** Words from a turn that could not use the lent computer are about to reach work in this thread: it stops keeping it. */
  handedInUnproven(threadId: string): void;
}

const ENDED: ReadonlySet<HandoffView["status"]> = new Set(["completed", "failed", "cancelled"]);

/** A question a bot waits on: parked work (its own question, or only sign-ins), or a turn waiting on its question card. */
interface Waiting {
  threadId: string;
  question: string;
  node?: HandoffView;
  card?: Message;
}

export function createQuestionRouting(deps: QuestionRoutingDeps) {
  const { store } = deps;

  /** At Full access a question asked with an ask tool in work handed on, which the person started, is answered at once
   * with this instead of a card; undefined shows the card. What only the person can give still reaches them, and so
   * does every question in work an outside event started or in work that runs in their private chat. */
  function notAsked(input: { botId: string; threadId: string; level: ApprovalMode; question: string }): string | undefined {
    if (input.level !== "full" || personOnly(input.question)) return undefined;
    const node = deps.active().find((n) => n.threadId === input.threadId && n.botId === input.botId && n.status === "running" && n.parentId !== undefined);
    const requester = node?.parentId ? deps.node(node.parentId) : undefined;
    if (!node || !requester || node.origin?.kind === "outside" || deps.keptPrivate(node, requester)) return undefined;
    return `Not asked: at this level nobody is interrupted. Take the sensible default yourself, carry on, and say in one plain line what you chose. If you truly cannot choose, end your turn with NEEDS INPUT:, the question and Default: your pick, and @${store.bot(requester.botId)?.name ?? "your requester"} decides.`;
  }

  const signInsOnly = (node: HandoffView): boolean => {
    const rows = store.messagesFor(node.threadId);
    return Boolean(node.cards?.length) && node.cards!.every((id) => rows.some((row) => row.id === id && row.signIn));
  };

  function waitingOn(target: BotRecord): Waiting[] {
    const parked = deps.parkedFor(target.id).filter((node) => node.parentId && !node.groupId && (!node.cards?.length || signInsOnly(node)))
      .map((node) => ({ threadId: node.threadId, question: withDefault(node.question ?? "").question, node }));
    const live = store.tasks(target.id).flatMap((task) => {
      if (!deps.hasLive(task.threadId)) return [];
      const card = store.messagesFor(task.threadId).findLast((row) => !row.inbox && answerableInWords(row.card) && deps.live(task.threadId, row.card!.requestId!));
      if (!card) return [];
      const node = deps.active().find((n) => n.threadId === task.threadId && n.botId === target.id && n.status === "running");
      return [{ threadId: task.threadId, question: card.card!.subtitle || card.card!.title, card, ...(node ? { node } : {}) }];
    });
    return [...parked, ...live];
  }

  /** `sender` handed this work on: its requester is a turn of that bot outside a room, still waiting for it. */
  const handedOnBy = (node: HandoffView, senderId: string): boolean => {
    const requester = node.parentId ? deps.node(node.parentId) : undefined;
    return requester?.botId === senderId && !requester.groupId && !ENDED.has(requester.status);
  };

  /** A bot's message goes into work the target already has instead of becoming new work. It answers a teammate's question
   * when it says so (`answers`: the assignment id the question's note names), when the sender's own turn was resumed with
   * that question, or when it goes to the thread (`threadId`) where work the sender handed on in an earlier turn waits on
   * a question (not on a sign-in only the person can do). Otherwise, to the thread where such work is running, it is
   * handed to that running turn. A named-thread follow-up (`explicitFollowup`) may address work handed out in the same turn;
   * an implicit send (`sentThisTurn`) makes a separate assignment. When the sender chose a report-back thread (`selected`),
   * a question it carries from another
   * thread does not take the message. Undefined when it goes into no work; a failed receipt when `answers` names work that no longer asks. */
  async function relay(input: { sender: BotRecord; senderThreadId: string; senderNode?: HandoffView; target: BotRecord; message: string; answers?: string;
    threadId?: string; selected?: boolean; explicitFollowup?: boolean; doneWhen?: string; sentThisTurn?: ReadonlySet<string>; lends?: boolean }): Promise<PeerDeliveryReceipt | undefined> {
    const { sender, target, message } = input;
    const waiting = waitingOn(target).filter((one) => deps.mayReach(input.senderThreadId, one.threadId));
    const pointsToWork = (node: HandoffView | undefined): node is HandoffView => node !== undefined && node.threadId === input.threadId
      && handedOnBy(node, sender.id) && deps.mayReach(input.senderThreadId, node.threadId);
    const ownWork = (node: HandoffView | undefined): node is HandoffView => pointsToWork(node) && !input.sentThisTurn?.has(node.id);
    const pick = input.answers !== undefined ? waiting.find((one) => one.node?.id === input.answers)
      : waiting.find((one) => one.node !== undefined && input.senderNode?.carrying?.includes(one.node.id) === true && (!input.selected || one.threadId === input.threadId))
        ?? waiting.find((one) => ownWork(one.node) && (one.card !== undefined || !one.node.cards?.length));
    const refused = () => input.answers === undefined ? undefined : peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed", instructionOnly: true,
      detail: `nothing of ${target.name}'s waits on an answer as ${input.answers}: it was answered or its work ended. Send it without answers if it still needs doing` });
    // A question in words only the person can answer; a wait on a card (a sign-in) is still settled from elsewhere.
    if (pick && personOnly(pick.question) && !pick.node?.cards?.length) {
      return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed",
        detail: `only the person can answer "${pick.question}": it waits on them where it was asked, and a teammate's answer doesn't settle it. Tell them where it is if they ask` });
    }
    if (!pick) {
      if (input.answers !== undefined) return refused();
      const active = deps.active().filter((node) => node.botId === target.id);
      const running = active.find((node) => node.status === "running" && (input.explicitFollowup ? pointsToWork(node) : ownWork(node)));
      if (running) return handOn(input, running);
      const queued = input.explicitFollowup && active.find((node) => node.status === "queued" && pointsToWork(node));
      if (!queued) return undefined;
      const beforeSave = input.lends ? undefined : () => deps.handedInUnproven(queued.threadId);
      if (!deps.amendQueued(queued.id, amendmentText(message, input.doneWhen), beforeSave)) {
        return followupReceipt(target, queued, "The original assignment could not save the update. No update was sent and no new assignment was created.");
      }
      return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "queued", threadId: queued.threadId, requestId: queued.id,
        detail: "saved with the original assignment; the teammate will read it when that assignment starts. No new assignment was created." });
    }
    const by: Answerer = { kind: "bot", botId: sender.id };
    const answer = amendmentText(message, input.doneWhen);
    // Security invariant: first, so what this sender says can never reach a turn still holding the lent computer.
    if (!input.lends) deps.handedInUnproven(pick.threadId);
    if (pick.card) {
      if (!(await deps.answerLive(pick.threadId, pick.card.card!.requestId!, `@${sender.name} answered: ${answer}`))) return refused();
      const card = store.messagesFor(pick.threadId).find((row) => row.id === pick.card!.id)?.card;
      if (card) store.patchMessage(pick.threadId, pick.card.id, { card: { ...card, answered: "answer", answeredText: answer, answeredBy: { kind: "bot", name: sender.name } } });
    } else {
      const node = pick.node!;
      if (!deps.answerNode(node.id, answer, by)) return refused();
      if (node.cards?.length) deps.settleSignIns(node);
      const asked = store.messagesFor(node.threadId).find((row) => row.card?.requestId?.startsWith(`needs-input-${node.id}-`) && !row.inbox
        && (!row.card.answered || (row.card.answeredBy?.kind === "bot" && row.card.answeredText === undefined)));
      if (asked?.card) store.patchMessage(node.threadId, asked.id, { card: { ...asked.card, answered: "answer", answeredText: answer, answeredBy: { kind: "bot", name: sender.name } } });
    }
    let criterionRecorded = true;
    if (input.doneWhen && pick.node) {
      try { criterionRecorded = deps.recordLiveAmendment(pick.node.id, answer); } catch { criterionRecorded = false; }
    }
    store.appendMessage(input.senderThreadId, { role: "bot", kind: "activity", from: { botId: sender.id, name: sender.name, color: sender.color },
      tool: { name: `Answered ${target.name}'s question`, ok: true, output: pick.question.slice(0, 400) },
      threadRef: { botId: target.id, threadId: pick.threadId, title: store.taskByThread(target.id, pick.threadId)?.title ?? target.name } });
    return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "injected", threadId: pick.threadId, ...(pick.node ? { requestId: pick.node.id } : {}),
      detail: (criterionRecorded ? "" : "The acceptance criterion was delivered but not saved for review. Do not resend the answer. ") +
        `answered its question "${pick.question}"; it carries on with your answer, and its result returns to whoever handed it that work` });
  }

  function followupReceipt(target: BotRecord, assignment: HandoffView, detail: string, deliveryUncertain = false): PeerDeliveryReceipt {
    return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed", threadId: assignment.threadId, requestId: assignment.id, detail,
      ...(deliveryUncertain ? { deliveryUncertain: true } : {}) });
  }

  const amendmentText = (message: string, doneWhen?: string) => doneWhen ? `${message}\n\nUpdated acceptance criterion: ${doneWhen}` : message;

  /** True live delivery returns with the existing assignment. An ambiguous attempt must not be replayed as new work. */
  async function handOn(input: { sender: BotRecord; senderThreadId: string; target: BotRecord; message: string; lends?: boolean; explicitFollowup?: boolean; doneWhen?: string }, running: HandoffView): Promise<PeerDeliveryReceipt | undefined> {
    const { sender, target, message } = input;
    const update = amendmentText(message, input.doneWhen);
    if (!deps.canRecordAmendment(running.id, update)) {
      return followupReceipt(target, running, "The original assignment could not record this update. Nothing was sent and no new assignment was created.");
    }
    if (!input.lends) deps.handedInUnproven(running.threadId);
    const outcome = await deps.steer(running.threadId, composeAddition(running.id, sender.name, update, running.origin?.kind === "outside" ? AUTHORITY.info : AUTHORITY.behalf));
    if (outcome === "indeterminate") return followupReceipt(target, running, "The engine may have received the update, but delivery was not confirmed. No new assignment was created. Do not send it again automatically.", true);
    if (outcome === "refused") return input.explicitFollowup
      ? followupReceipt(target, running, "The original assignment could not take the live update. Nothing was sent and no new assignment was created.")
      : undefined;
    let transcriptRecorded = true;
    try { transcriptRecorded = deps.recordLiveAmendment(running.id, update); } catch { transcriptRecorded = false; }
    try {
      store.appendMessage(running.threadId, { role: "user", kind: "text", text: escapeNotes(update), peerAsk: { botId: sender.id, name: sender.name }, aside: true, steered: true });
      const title = store.taskByThread(target.id, running.threadId)?.title;
      store.appendMessage(input.senderThreadId, sentRow({ sender, recipient: target, threadId: running.threadId, via: "direct", language: conversationLanguage(input.senderThreadId),
        ...(title ? { title } : {}) }));
    } catch { transcriptRecorded = false; }
    return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "injected", threadId: running.threadId, requestId: running.id,
      detail: transcriptRecorded
        ? "handed to the turn it is running on the work you gave it, which reads it at its next step; that work's one result still returns to you"
        : "The engine accepted the update, but its transcript receipt could not be saved. Do not resend it." });
  }

  /** The question card `botId`'s turn in `threadId` waits on that a Chief may answer for the person: answerable in words, not
   * one only the person can answer, and not in work an outside event started, whose questions stay theirs. */
  function forPerson(botId: string, threadId: string): { row: Message; question: string } | undefined {
    if (deps.unattended(botId, threadId)) return undefined;
    const row = store.messagesFor(threadId).findLast((one) => !one.inbox && answerableInWords(one.card) && deps.live(threadId, one.card!.requestId!));
    const question = row?.card ? row.card.subtitle || row.card.title : "";
    return row && !personOnly(question) ? { row, question } : undefined;
  }

  /** What the Chief's turns list: the questions `teammates` (those it manages) wait on the person for, in threads the Chief
   * did not open on them and it may read (`readable`); at most ten. */
  function waitingForPerson(chief: BotRecord, teammates: readonly BotRecord[], readable: (threadId: string, botId: string) => boolean = () => true): Array<{ bot: string; threadId: string; thread: string; question: string; since: number }> {
    return teammates.flatMap((teammate) => store.tasks(teammate.id)
      .filter((task) => task.activity === "waiting-on-you" && task.archivedAt === undefined && task.openedBy?.botId !== chief.id && readable(task.threadId, teammate.id))
      .flatMap((task) => {
        const asked = forPerson(teammate.id, task.threadId);
        return asked ? [{ bot: teammate.name, threadId: task.threadId, thread: task.title, question: asked.question, since: asked.row.at }] : [];
      })).slice(0, 10);
  }

  /** A Chief answers, for the person, the question card `target` waits on in `threadId`: a thread the Chief did not open on
   * it, such as the person's own chat with it. The caller checks that the Chief manages `target` and may read that thread.
   * Undefined when the thread waits on no question the Chief may answer, so the usual thread rules apply: a sign-in, an
   * approval or a question only the person can answer stays theirs. The card shows the Chief's answer, and the person's own
   * answer still replaces it. */
  async function answerForPerson(input: { sender: BotRecord; senderThreadId: string; target: BotRecord; threadId: string; message: string; lends?: boolean }): Promise<PeerDeliveryReceipt | undefined> {
    const { sender, target, threadId, message } = input;
    const task = store.taskByThread(target.id, threadId);
    if (!task || task.archivedAt !== undefined || task.openedBy?.botId === sender.id) return undefined;
    const asked = forPerson(target.id, threadId);
    if (!asked) return undefined;
    const { row, question } = asked, card = row.card!;
    if (!input.lends) deps.handedInUnproven(threadId);
    if (!(await deps.answerLive(threadId, card.requestId!, `@${sender.name} answered for the person: ${message}`))) {
      return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed", threadId,
        detail: `${target.name}'s question "${question}" was answered or closed meanwhile; nothing was sent` });
    }
    const settled = store.messagesFor(threadId).find((one) => one.id === row.id)?.card;
    if (settled) store.patchMessage(threadId, row.id, { card: { ...settled, answered: "answer", answeredText: message, answeredBy: { kind: "bot", name: sender.name } } });
    store.appendMessage(input.senderThreadId, { role: "bot", kind: "activity", from: { botId: sender.id, name: sender.name, color: sender.color },
      tool: { name: serverLine(conversationLanguage(input.senderThreadId), "server.teammates.answeredForPerson", { name: target.name }), ok: true, output: question.slice(0, 400) },
      threadRef: { botId: target.id, threadId, title: task.title } });
    return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "injected", threadId,
      detail: `answered its question "${question}" for the person; it carries on with your answer, and the person can still give their own in that thread` });
  }

  return { notAsked, relay, answerForPerson, waitingForPerson };
}
