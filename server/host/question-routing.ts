// Who answers a bot's question. At Full access a question asked with an ask tool in work handed on that the
// person started is not put to them: the bot takes its default, or hands a real choice to its requester.
// Below Full access the bot that handed the work on answers a question it could have decided itself (its own level is
// at least the asker's, the asker raised it with a question tool as one plain question, and it is no sign-in, payment,
// secret, outward send or publishing), and the thread says it did; left unanswered, it goes to the person. Otherwise a
// question waits for the person, and an answer counts wherever it is given, also when their Chief or another
// bot passes it on to the bot that asks, naming the question it answers. What the bot that handed work on sends to the
// thread that work runs in goes into that work: it answers the question the work waits on, or reaches its running turn.
// A Chief may also answer, for the person, a question a teammate it manages puts to them in a thread the Chief did not open.
import { levelWithin, type ApprovalMode } from "../../shared/approval-mode.ts";
import type { AskQuestion } from "../../shared/ask-question.ts";
import type { SteerOutcome } from "../contracts.ts";
import type { HandoffView } from "../coordinator.ts";
import { peerDeliveryReceipt, type PeerDeliveryReceipt } from "../peer-delivery.ts";
import { escapeNotes } from "../peer-provenance.ts";
import { isOutboundTool } from "../../shared/outbound.ts";
import { AUTHORITY } from "../provenance-label.ts";
import { composeAddition } from "../runtime/envelope.ts";
import { outwardChoice, outwardOnly, personOnly, withDefault } from "../runtime/questions.ts";
import type { Answerer } from "../runtime/types.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { askKind } from "./ask-kind.ts";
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
  /** Hands `text` to the turn running in `threadId`, read at its next step as a person's line sent mid-turn is; false when
   * its engine cannot take it now. */
  steer(threadId: string, text: string): Promise<SteerOutcome>;
  amendAssignment(id: string, text: string): boolean;
  isolateAmendment(id: string): boolean;
  /** Work the sender's conversation carries may reach this thread: confined work reaches only what is confined already. */
  mayReach(fromThreadId: string, toThreadId: string): boolean;
  /** Words from a turn that could not use the lent computer are about to reach work in this thread: it stops keeping it. */
  handedInUnproven(threadId: string): void;
  /** A bot already answered a question this work was parked on, or the live question card its turn waited on. */
  answeredByBot(id: string): boolean;
  /** A question of this work that its requester was to decide went to the person instead, as it was left unanswered:
   * "waiting" while the work still waits on that question, "settled" once it moved on. */
  wentToPerson(id: string): "waiting" | "settled" | undefined;
  /** A bot answered the live question card this work's turn waited on: recorded once the turn took the answer. */
  recordBotAnswer(id: string, botId: string): void;
  /** The turn in `threadId` is driven from the far side (a guest, the bot API or a linked place): nothing is answered for the person there. */
  farSide(threadId: string): boolean;
  /** The level `botId`'s conversation in `threadId` runs at: what it may decide without asking the person. */
  levelOf(botId: string, threadId: string): ApprovalMode;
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

  /** The running work `botId` does in `threadId` that a bot handed on, and the node of the turn that handed it on. */
  function handedOn(botId: string, threadId: string): { node?: HandoffView; requester?: HandoffView } {
    const node = deps.active().find((n) => n.threadId === threadId && n.botId === botId && n.status === "running" && n.parentId !== undefined);
    return { node, requester: node?.parentId ? deps.node(node.parentId) : undefined };
  }

  /** The name of the bot that handed on the work `botId` runs in `threadId`: the thread says it, not the person, decides. */
  function decider(botId: string, threadId: string): string | undefined {
    try {
      const { requester } = handedOn(botId, threadId);
      return requester ? store.bot(requester.botId)?.name : undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether the bot that handed this work on could have decided, instead of the person, a question its delegate asks at
   * `level`. Its own conversation's level is at least the asker's, so an answer never carries more than it may do without
   * asking the person; it may reach the asker's thread; it is not the asker; it can take a turn now; it has not answered
   * this work once already, nor left a question of it unanswered. What the question asks is screened by its callers (no
   * sign-in, payment, secret, outward send or publishing). Security: fails closed to asking the person, so a read error
   * never drops a question or breaks a turn. */
  function couldDecide(node: HandoffView, requester: HandoffView, level: ApprovalMode): boolean {
    try {
      if (deps.farSide(node.threadId) || !deps.mayReach(requester.threadId, node.threadId)) return false;
      if (node.reply === "none" || node.botId === requester.botId || ENDED.has(requester.status)) return false;
      if (deps.parkedFor(requester.botId).some(parked => parked.id === requester.id) || deps.hasLive(requester.threadId)) return false;
      if (deps.answeredByBot(node.id) || deps.wentToPerson(node.id) !== undefined) return false;
      return levelWithin(level, deps.levelOf(requester.botId, requester.threadId));
    } catch {
      return false;
    }
  }

  /** Each work's turn whose ask notAsked sent to its requester, with the words it asked: that question, ended on in the
   * same turn, may go there too. */
  const askedRequester = new Map<string, { executions: number; asked: Set<string> }>();
  const sameWords = (text: string) => text.toLowerCase().replace(/[\s"'“”„«»?¿!.:;,]+/gu, " ").trim();

  /** Security: this turn tried a tool that sends, posts, publishes or pays, so what it asks may be whether to: only the
   * person authorizes that below Full access. */
  function triedOutward(node: HandoffView): boolean {
    const since = node.startedAt ?? node.createdAt;
    return store.messagesFor(node.threadId).some((row) => row.at >= since && row.tool?.itemId !== undefined && (!node.groupId || row.from?.botId === node.botId)
      && isOutboundTool(row.tool.name));
  }

  /** At the end of a delegate's turn below Full access: whether `question`, the one it ends on, goes to the bot that
   * handed the work on. Security: only when this very turn asked that same question with a question tool as one plain
   * question, which notAsked sent there; a question typed at the end of a turn carries no type of its own, so any other is
   * the person's. */
  function answersDelegates(node: HandoffView, requester: HandoffView, level: ApprovalMode, question: string): boolean {
    try {
      const mark = askedRequester.get(node.id);
      askedRequester.delete(node.id);
      const asked = mark?.executions === node.executions && sameWords(question) !== "" && mark.asked.has(sameWords(question));
      return asked && !triedOutward(node) && couldDecide(node, requester, level);
    } catch {
      return false;
    }
  }

  /** Security: outside-origin, private-chat and person-only questions stay on the person's card, and so, below Full access,
   * does any ask not raised as one plain question with a question tool, and any outward authorization. What the request
   * is decides first (askKind); its words can only keep it with the person. Fails closed on read errors. */
  function notAsked(input: { botId: string; threadId: string; level: ApprovalMode; question: string; asks?: readonly AskQuestion[]; choices?: readonly string[]; tool?: string;
    declinable?: boolean; requiresExplicitApproval?: boolean }): string | undefined {
    const kind = askKind({ ...input, summary: input.question });
    if (kind === "person" || (input.level !== "full" && kind !== "choice")) return undefined;
    const offered = input.asks?.flatMap((ask) => ask.options.flatMap((option) => [option.label, option.description ?? ""])) ?? [];
    const words = [input.question, ...(input.asks?.map((ask) => ask.question) ?? []), ...offered];
    if (words.some(personOnly)) return undefined;
    let who = "your requester";
    try {
      const { node, requester } = handedOn(input.botId, input.threadId);
      if (!node || !requester || node.origin?.kind === "outside" || deps.keptPrivate(node, requester)) return undefined;
      if (input.level !== "full" && (words.some(outwardOnly) || offered.some(outwardChoice) || triedOutward(node) || !couldDecide(node, requester, input.level))) return undefined;
      who = store.bot(requester.botId)?.name ?? "your requester";
      if (input.level !== "full") {
        const mark = askedRequester.get(node.id);
        const asked = mark?.executions === node.executions ? mark.asked : new Set<string>();
        for (const words of [input.question, ...(input.asks?.map((ask) => ask.question) ?? [])]) if (sameWords(words)) asked.add(sameWords(words));
        askedRequester.set(node.id, { executions: node.executions, asked });
      }
    } catch {
      return undefined;
    }
    // Below Full access the requester decides, not the asker: the question goes to it as a NEEDS INPUT turn.
    if (input.level !== "full") return `Not asked: @${who} handed you this work and decides this, not the person. End your turn with NEEDS INPUT: and this same question word for word, then Default: your pick, and @${who} answers it; do only what does not depend on the answer first.`;
    return `Not asked: at this level nobody is interrupted. Take the sensible default yourself, carry on, and say in one plain line what you chose. If you truly cannot choose, end your turn with NEEDS INPUT:, the question and Default: your pick, and @${who} decides.`;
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
   * handed to that running turn. Work handed out in this very turn (`sentThisTurn`) stays apart: a second assignment is its
   * own. When the sender chose `threadId` itself (`selected`: a report-back thread it steers), a question it carries from another
   * thread does not take the message. Undefined when it goes into no work; a failed receipt when `answers` names work that no longer asks. */
  async function relay(input: { sender: BotRecord; senderThreadId: string; senderNode?: HandoffView; target: BotRecord; message: string; answers?: string;
    threadId?: string; selected?: boolean; chiefFollowup?: boolean; sentThisTurn?: ReadonlySet<string>; lends?: boolean }): Promise<PeerDeliveryReceipt | undefined> {
    const { sender, target, message } = input;
    const waiting = waitingOn(target).filter((one) => deps.mayReach(input.senderThreadId, one.threadId));
    const ownWork = (node: HandoffView | undefined): node is HandoffView => node !== undefined && node.threadId === input.threadId
      && !input.sentThisTurn?.has(node.id) && handedOnBy(node, sender.id) && deps.mayReach(input.senderThreadId, node.threadId);
    const pick = input.chiefFollowup ? undefined : input.answers !== undefined ? waiting.find((one) => one.node?.id === input.answers)
      : waiting.find((one) => one.node !== undefined && input.senderNode?.carrying?.includes(one.node.id) === true && (!input.selected || one.threadId === input.threadId))
        ?? waiting.find((one) => ownWork(one.node) && (one.card !== undefined || !one.node.cards?.length));
    const refused = () => input.answers === undefined ? undefined : peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed", instructionOnly: true,
      detail: `nothing of ${target.name}'s waits on an answer as ${input.answers}: it was answered or its work ended. Send it without answers if it still needs doing` });
    // A question in words only the person can answer; a wait on a card (a sign-in) is still settled from elsewhere.
    if (pick && personOnly(pick.node?.question ?? pick.question) && !pick.node?.cards?.length) {
      return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed",
        detail: `only the person can answer "${pick.question}": it waits on them where it was asked, and a teammate's answer doesn't settle it. Tell them where it is if they ask` });
    }
    // A question the turn carried went to the person when it was left unanswered, and the work moved on since: a late
    // answer from that turn is not a second one, nor an answer to a later question, nor a message into the work.
    const late = input.senderNode?.carrying?.map((id) => deps.node(id)).find((node) => node?.botId === target.id && deps.wentToPerson(node.id) === "settled");
    if (late) {
      return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed", threadId: late.threadId,
        detail: `${target.name}'s question went to the person because it was not answered in time, and it was answered there; nothing was sent` });
    }
    if (!pick) {
      if (input.answers !== undefined) return refused();
      const named = input.chiefFollowup ? deps.active().find(node =>
        node.botId === target.id && node.threadId === input.threadId && !node.groupId && !node.cards?.length &&
        node.reply === "resume" && node.mode === "work" && node.parentId !== undefined && handedOnBy(node, sender.id) &&
        deps.node(node.parentId)?.threadId === input.senderThreadId && deps.mayReach(input.senderThreadId, node.threadId)) : undefined;
      if (named?.status === "running" && !deps.hasLive(named.threadId)) return handOn(input, named);
      if (named?.status === "queued" && deps.amendAssignment(named.id, message)) {
        if (!input.lends) deps.handedInUnproven(named.threadId);
        return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "queued", threadId: named.threadId, requestId: named.id,
          detail: "saved with the original assignment; the teammate will read the update when that assignment starts" });
      }
      if (input.chiefFollowup) return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed",
        ...(named ? { threadId: named.threadId, requestId: named.id } : {}),
        detail: "No update was confirmed on that active assignment. No new assignment was created." });
      return handOn(input, deps.active().find(node => node.botId === target.id && node.status === "running" && ownWork(node)));
    }
    const by: Answerer = { kind: "bot", botId: sender.id };
    // Security invariant: first, so what this sender says can never reach a turn still holding the lent computer.
    if (!input.lends) deps.handedInUnproven(pick.threadId);
    if (pick.card) {
      if (!(await deps.answerLive(pick.threadId, pick.card.card!.requestId!, `@${sender.name} answered: ${message}`))) return refused();
      if (pick.node) deps.recordBotAnswer(pick.node.id, sender.id);
      const card = store.messagesFor(pick.threadId).find((row) => row.id === pick.card!.id)?.card;
      if (card) store.patchMessage(pick.threadId, pick.card.id, { card: { ...card, answered: "answer", answeredText: message, answeredBy: { kind: "bot", name: sender.name } } });
    } else {
      const node = pick.node!;
      if (!deps.answerNode(node.id, message, by)) return refused();
      if (node.cards?.length) deps.settleSignIns(node);
      const asked = store.messagesFor(node.threadId).find((row) => row.card?.requestId?.startsWith(`needs-input-${node.id}-`) && !row.inbox
        && (!row.card.answered || (row.card.answeredBy?.kind === "bot" && row.card.answeredText === undefined)));
      if (asked?.card) store.patchMessage(node.threadId, asked.id, { card: { ...asked.card, answered: "answer", answeredText: message, answeredBy: { kind: "bot", name: sender.name } } });
    }
    store.appendMessage(input.senderThreadId, { role: "bot", kind: "activity", from: { botId: sender.id, name: sender.name, color: sender.color },
      tool: { name: `Answered ${target.name}'s question`, ok: true, output: pick.question.slice(0, 400) },
      threadRef: { botId: target.id, threadId: pick.threadId, title: store.taskByThread(target.id, pick.threadId)?.title ?? target.name } });
    return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "injected", threadId: pick.threadId, ...(pick.node ? { requestId: pick.node.id } : {}),
      detail: `answered its question "${pick.question}"; it carries on with your answer, and its result returns to whoever handed it that work` });
  }

  /** The sender's message, to the turn running the work it handed on: the turn reads it at its next step, and that work's one
   * result still returns once. Undefined when no such turn runs or its engine cannot take it now. */
  async function handOn(input: { sender: BotRecord; senderThreadId: string; target: BotRecord; message: string; lends?: boolean; chiefFollowup?: boolean }, running: HandoffView | undefined): Promise<PeerDeliveryReceipt | undefined> {
    const { sender, target, message } = input;
    if (running && !input.lends) deps.handedInUnproven(running.threadId);
    if (!running) return undefined;
    if (input.chiefFollowup && !deps.isolateAmendment(running.id)) {
      return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed", threadId: running.threadId, requestId: running.id,
        detail: "The assignment is no longer running. No update or new assignment was sent." });
    }
    // Once an update is queued, later updates must follow it instead of overtaking it in the live turn.
    const waitingForEarlierAmendment = input.chiefFollowup && deps.node(running.id)?.hasPendingAmendments;
    const delivery = waitingForEarlierAmendment ? "refused"
      : await deps.steer(running.threadId, composeAddition(running.id, sender.name, message,
        running.origin?.kind === "outside" ? AUTHORITY.info : AUTHORITY.behalf));
    if (delivery !== "steered") {
      if (delivery === "refused" && !input.chiefFollowup) return undefined;
      if (delivery === "refused" && deps.amendAssignment(running.id, message)) {
        return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "queued", threadId: running.threadId, requestId: running.id,
          detail: "saved on the original assignment to apply after its current turn; no extra assignment was created" });
      }
      return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "failed", threadId: running.threadId, requestId: running.id,
        detail: delivery === "indeterminate" ? "The update may have reached the engine; delivery was not confirmed. Do not resend it automatically."
          : waitingForEarlierAmendment ? "The update could not be saved behind earlier amendments. No live update was attempted and no new assignment was created."
          : "The engine refused the live update. No new assignment was created." });
    }
    store.appendMessage(running.threadId, { role: "user", kind: "text", text: escapeNotes(message), peerAsk: { botId: sender.id, name: sender.name }, aside: true, steered: true });
    const title = store.taskByThread(target.id, running.threadId)?.title;
    store.appendMessage(input.senderThreadId, sentRow({ sender, recipient: target, threadId: running.threadId, via: "direct", language: conversationLanguage(input.senderThreadId),
      ...(title ? { title } : {}) }));
    return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "injected", threadId: running.threadId, requestId: running.id,
      detail: "handed to the turn it is running on the work you gave it, which reads it at its next step; that work's one result still returns to you" });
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
    const waiting = deps.active().find((node) => node.threadId === threadId && node.botId === target.id && node.status === "running");
    if (waiting) deps.recordBotAnswer(waiting.id, sender.id);
    const settled = store.messagesFor(threadId).find((one) => one.id === row.id)?.card;
    if (settled) store.patchMessage(threadId, row.id, { card: { ...settled, answered: "answer", answeredText: message, answeredBy: { kind: "bot", name: sender.name } } });
    store.appendMessage(input.senderThreadId, { role: "bot", kind: "activity", from: { botId: sender.id, name: sender.name, color: sender.color },
      tool: { name: serverLine(conversationLanguage(input.senderThreadId), "server.teammates.answeredForPerson", { name: target.name }), ok: true, output: question.slice(0, 400) },
      threadRef: { botId: target.id, threadId, title: task.title } });
    return peerDeliveryReceipt({ botId: target.id, botName: target.name, outcome: "injected", threadId,
      detail: `answered its question "${question}" for the person; it carries on with your answer, and the person can still give their own in that thread` });
  }

  return { notAsked, decider, relay, answerForPerson, waitingForPerson, answersDelegates };
}
