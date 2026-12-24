import { liveCardKind } from "../shared/live-approval.ts";
import { widgetActions, widgetFields, type WidgetNode } from "../shared/widget.ts";
import { workNote, type WorkNote } from "./meeting-blocker-notes.ts";
import type { Message } from "./store.ts";

export interface BlockerQuestion {
  botId: string;
  question: string;
  choices: string[];
  source: { threadId: string; messageId: string; revision?: number; requestId?: string; fixedOptions?: true; textHash?: string };
}

export interface BlockerSources {
  cards(): ReadonlyArray<{ threadId: string; botId: string | null; messageId?: string; copyOf: string | null }>;
  work(): ReadonlyArray<{ threadId: string; botId: string }>;
  waiting?(botId: string): readonly string[];
  reads(threadId: string): boolean;
  owner(threadId: string): string | undefined;
  messages(threadId: string): readonly Message[];
  redact(value: string): string;
}

const plain = (value: string) => value.replace(/\s+/g, " ").trim();
const asks = (value: unknown): value is string => typeof value === "string" && /[?？؟]/u.test(value);

function textQuestion(node: WidgetNode): string | undefined {
  if (node.type === "Text" && asks(node.value)) return node.value;
  for (const child of node.children ?? []) {
    const text = textQuestion(child);
    if (text) return text;
  }
}

function readQuestion(message: Message, clean: (text: string) => string) {
  if (message.role !== "bot" || message.inbox || message.automation?.copyOf) return;
  const { card, widget } = message;
  if (message.kind === "options" && card?.requestId && liveCardKind(card) === "question" && !card.stopped) {
    if (card.requestType !== "question" && (card.requestType || !card.questionRequest)) return;
    const asked = card.questionRequest?.questions;
    if (asked && (asked.length !== 1 || asked[0]!.multiSelect)) return;
    const question = asked?.[0]?.question || card.subtitle || card.title;
    const choices = asked?.[0]?.options.map(o => o.label) ?? card.options;
    const fixedOptions = card.fixedOptions || asked?.[0]?.custom === false;
    if (!choices.length && fixedOptions) return;
    return { question: clean(question), choices: choices.map(clean), requestId: card.requestId, ...(fixedOptions ? { fixedOptions: true as const } : {}) };
  }
  if (message.kind !== "widget" || !widget || widget.settled || widget.root.type !== "Card" || widgetFields(widget.root).length) return;
  const question = textQuestion(widget.root) ?? (asks(widget.root.title) ? widget.root.title : undefined);
  if (!question) return;
  const buttons = widgetActions(widget.root);
  // A meeting can repeat a question and its labels. It must never replay a widget's action or hidden payload.
  if (buttons.length < 2 || buttons.some(b => b.kind !== "button" || b.client || b.tone || !["answer", "message"].includes(b.action.type))) return;
  return { question: clean(question), choices: buttons.map(b => clean(b.label)), revision: widget.rev ?? 0 };
}

type CheckNote = {
  read(note: WorkNote): BlockerQuestion | null | undefined;
  working(botId: string): void;
};

function fromThread(sources: BlockerSources, botId: string, threadId: string, messageId?: string, check?: CheckNote) {
  if (!sources.reads(threadId) || sources.owner(threadId) !== botId) return [];
  const messages = sources.messages(threadId);
  const message = messageId ? messages.find(m => m.id === messageId)
    : messages.findLast(m => m.kind === "widget" || m.role === "user");
  if (!messageId && check && message?.role === "user") {
    if (message.requestPending && !message.requestCancelled && !message.automated && !message.peerAsk) check.working(botId);
    const note = workNote(botId, threadId, messages, value => sources.redact(value));
    if (!note) return [];
    const question = check.read(note);
    return question ? [{ ...question, at: note.at }] : [];
  }
  if (!message || (message.from && message.from.botId !== botId)) return [];
  const item = readQuestion(message, value => sources.redact(value) === value ? plain(value) : "");
  if (!item) return [];
  const { question, choices, ...identity } = item;
  if (!question || question.length > 400 || choices.length > 12 || choices.some(c => !c || c.length > 120) || new Set(choices).size !== choices.length) return [];
  const source: BlockerQuestion["source"] = { threadId, messageId: message.id, ...identity };
  return [{ botId, question, choices, at: message.at, source }];
}

export function blockerQuestions(sources: BlockerSources, seats: readonly string[], check?: CheckNote): BlockerQuestion[] {
  const allCards = sources.cards();
  const cards = allCards.filter(c => !c.copyOf && c.messageId && c.botId && seats.includes(c.botId));
  const reserved = new Set(allCards.map(card => card.threadId));
  const work = sources.work().filter(item => !reserved.has(item.threadId));
  const seen = new Set<string>();
  return seats.flatMap(botId => [
    ...cards.filter(c => c.botId === botId).flatMap(c => fromThread(sources, botId, c.threadId, c.messageId)),
    ...work.filter(t => t.botId === botId).flatMap(t => fromThread(sources, botId, t.threadId, undefined, check)),
  ].sort((a, b) => b.at - a.at).filter(q => {
    const id = q.source.threadId + ":" + q.source.messageId;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }).slice(0, 5).map(({ question, choices, source }) => ({ botId, question, choices, source }))).slice(0, 20);
}

export function sameWorkReply(sources: BlockerSources, entry: Pick<BlockerQuestion, "source" | "botId">): boolean {
  const { threadId, messageId, revision, requestId, textHash } = entry.source;
  if (!textHash || requestId || revision !== undefined || !sources.reads(threadId) || sources.owner(threadId) !== entry.botId ||
      sources.cards().some(card => card.threadId === threadId) ||
      !sources.work().some(t => t.threadId === threadId && t.botId === entry.botId)) return false;
  const note = workNote(entry.botId, threadId, sources.messages(threadId), value => sources.redact(value));
  return note?.source.messageId === messageId && note.source.textHash === textHash;
}

export function stillOpen(sources: BlockerSources, entry: BlockerQuestion): boolean {
  const { threadId, messageId, revision, requestId, textHash } = entry.source;
  if (textHash) return sameWorkReply(sources, entry);
  return fromThread(sources, entry.botId, threadId, requestId ? messageId : undefined).some(fresh =>
    fresh.source.messageId === messageId && fresh.source.revision === revision && fresh.source.requestId === requestId &&
    fresh.source.fixedOptions === entry.source.fixedOptions && fresh.question === entry.question &&
    fresh.choices.length === entry.choices.length && fresh.choices.every((choice, i) => choice === entry.choices[i]));
}
