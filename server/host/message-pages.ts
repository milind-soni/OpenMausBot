import type { Message, Store } from "../store.ts";
import { messagesAround } from "../thread-history.ts";
import { toolResultPrefix } from "../tool-results.ts";

const MESSAGE_PAGE_MAX = 200;
/** How much of a tool step's output a conversation page or a live frame carries: the rest is fetched when the step is
 * opened, so switching to a conversation full of tool steps stays light. */
export const TOOL_OUTPUT_PREVIEW = 1_000;

/** undefined = absent, null = present but unusable (the caller answers 400). */
export function pageSize(raw: string | null): number | null | undefined {
  if (raw === null) return undefined;
  const size = Number(raw);
  if (!Number.isInteger(size) || size < 0) return null;
  return Math.min(size, MESSAGE_PAGE_MAX);
}

/** Provenance and Telegram reply context belong to the stored message and provider, not the client wire. */
export function withoutServerMessageContext(message: Message): Message {
  if (message.wordsFrom === undefined && message.telegramReplyContext === undefined && message.answersRequest === undefined) return message;
  const { wordsFrom: _wordsFrom, telegramReplyContext: _telegramReplyContext, answersRequest: _answersRequest, ...rest } = message;
  return rest;
}

export function withoutProposalMembers(stored: Message): Message {
  const message = withoutServerMessageContext(stored);
  const card = message.card;
  const request = card?.routineRequest;
  const operation = request?.operation;
  if (!card || !request || !operation || !("botIds" in operation)) return message;
  const { botIds: _members, ...shown } = operation;
  return { ...message, card: { ...card, routineRequest: { ...request, operation: shown } } };
}

export function slimMessage(message: Message): Message | Record<string, unknown> {
  const shown = withoutProposalMembers(message);
  if (shown.kind !== "screen" || !shown.png) return shown;
  const { png: _png, ...rest } = shown;
  return { ...rest, hasImage: true };
}

/** The same text in memory of its own. A slice keeps the whole text it was cut from for as long as it is kept itself, and
 * since Node 24.24 structuredClone gives a string back as it is, so the copy goes through a buffer. */
const ownCopy = (text: string) => Buffer.from(text, "utf16le").toString("utf16le");

/** A message as a conversation page and a live `message` or `message.patch` frame carry it: slimmed, and a plain tool
 * step's long output cut to a preview marked `clipped`. Input stays whole (labels parse it), and so do rows whose tool output is the reply itself (a teammate's
 * result, a relayed message, a handoff). */
export function pageMessage(message: Message): Message | Record<string, unknown> {
  const slim = slimMessage(message);
  const tool = message.tool;
  if (!tool || message.kind !== "activity" || message.relay || message.roomRequest || message.comm || message.threadRef) return slim;
  const output = tool.output;
  if (output === undefined || output.length <= TOOL_OUTPUT_PREVIEW) return slim;
  // Copied, so that a page that is kept (snapshot-tail.ts) keeps only what it shows of the output.
  return { ...slim, tool: { ...tool, output: ownCopy(toolResultPrefix(output, TOOL_OUTPUT_PREVIEW)), clipped: true } };
}

/** A conversation's messages one page at a time (newest first when `before` is absent), and the page around one message. */
export function messagePages(store: Pick<Store, "messagesFor" | "messagesTail" | "messagesBefore" | "activeLeaf">) {
  function messagePage(threadId: string, limit: number | undefined) {
    if (limit === undefined) {
      return { messages: store.messagesFor(threadId).map(withoutProposalMembers), activeLeafId: store.activeLeaf(threadId) };
    }
    const tail = store.messagesTail(threadId, limit);
    return { ...tail, messages: tail.messages.map(pageMessage) };
  }

  function messagePageBefore(threadId: string, before: string, limit: number) {
    const page = store.messagesBefore(threadId, before, limit);
    return page ? { ...page, messages: page.messages.map(pageMessage) } : null;
  }

  function messageWindow(threadId: string, messageId: string, limit: number) {
    const page = messagesAround(threadId, messageId, limit, () => ({ messages: store.messagesFor(threadId), activeLeafId: store.activeLeaf(threadId) }));
    return page ? { ...page, messages: page.messages.map(pageMessage) } : null;
  }

  return { messagePage, messagePageBefore, messageWindow };
}
