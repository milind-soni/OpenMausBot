import type { BoardItem } from "../../../shared/board";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import { personWait } from "../../../shared/person-wait";
import type { NeedsYouItem } from "../../../shared/today";
import { t } from "@/lib/i18n";
import { plainPreviewText } from "@/lib/plain-preview";
import { botLineText } from "@/lib/transcript-derivations";
import type { Message } from "@/state/store";
import { pendingApprovals } from "../PendingApproval";
import { inboxFixes, rowsIn, textOf } from "./inbox-view";

/** One thing that waits on this person in a team: an ask with its answer here, a password or sign-in that is given where
 * it was asked, something to fix, or work that is theirs. */
export type Waiting =
  | { kind: "ask" | "request"; id: string; at: number; row: InboxRow }
  | { kind: "fix"; id: string; at: number; item: NeedsYouItem }
  | { kind: "work"; id: string; at: number; item: BoardItem; ask: WorkAsk };

export type WorkAsk = "assigned" | "returned" | "review" | "question";

/** What a piece of work asks of the person `you`; null while it is with someone else, or once they said yes to it. */
export function workAsk(item: BoardItem, you: string | null): WorkAsk | null {
  if (!you) return null;
  if (item.state === "needs_person") return item.question?.person === you ? "question" : null;
  if (item.state !== "ready" || item.forPerson?.key !== you || item.handoff?.phase === "accepted") return null;
  const phase = item.handoff?.phase;
  return phase === "review" || phase === "returned" ? phase : "assigned";
}

export interface WaitingInput {
  view: InboxView | null;
  needsYou: readonly NeedsYouItem[] | undefined;
  work: Iterable<BoardItem>;
  you: string | null;
  resting: ReadonlySet<string>;
  /** Paused bots: what they asked waits until they are resumed. */
  held: ReadonlySet<string>;
}

function askedBy(one: Waiting): readonly string[] {
  const botId = one.kind === "work" ? one.ask === "question" ? one.item.holder?.botId : undefined
    : one.kind === "fix" ? "botId" in one.item ? one.item.botId : undefined : one.row.from.botId;
  return botId !== undefined ? [botId] : one.kind === "fix" && "botIds" in one.item ? one.item.botIds : [];
}

const rests = (one: Waiting, held: ReadonlySet<string>) => { const bots = askedBy(one); return bots.length > 0 && bots.every((botId) => held.has(botId)); };

/** Everything that waits on the person, the newest first, each thing once. MausBot's row counts these and its chat shows
 * these, so the two can't disagree. */
export function waitingOn({ view, needsYou, work, you, resting, held }: WaitingInput): Waiting[] {
  const list: Waiting[] = rowsIn(view, "needs-you").map((row) => ({ kind: "ask", id: row.id, at: row.at, row }));
  const threads = new Set(list.flatMap((one) => (one.kind === "ask" && one.row.origin ? [one.row.origin.threadId] : [])));
  for (const row of [...rowsIn(view, "info")].sort((a, b) => b.at - a.at)) {
    const threadId = row.origin?.threadId;
    if (row.kind !== "notice" || !threadId || threads.has(threadId) || !resting.has(threadId)) continue;
    threads.add(threadId);
    list.push({ kind: "request", id: row.id, at: row.at, row });
  }
  for (const item of inboxFixes(needsYou, view)) {
    if (item.threadId && item.kind === "question" && threads.has(item.threadId)) continue;
    list.push({ kind: "fix", id: `${item.kind}:${item.id}`, at: item.at, item });
  }
  for (const item of work) {
    const ask = workAsk(item, you);
    if (ask && !threads.has(item.threadId)) list.push({ kind: "work", id: item.threadId, at: item.updatedAt, item, ask });
  }
  return list.filter((one) => !rests(one, held)).sort((a, b) => b.at - a.at);
}

/** An open ask that reached the person's inbox, but for an approval, which stands above the chat's composer. */
const asksBelow = (message: Message) => message.inbox?.kind === "ask" && !pendingApprovals([message]).length && personWait({ ...message, inbox: undefined }) !== null;

/** A chat's lines without what is told by its cards: news of the person's work, every open ask, and who wants to use a
 * bot, open or answered. */
export function withoutWorkNews(messages: Message[]): Message[] {
  const elsewhere = (message: Message) => Boolean(message.inbox?.work || message.card?.accessRequest) || asksBelow(message);
  return messages.some(elsewhere) ? messages.filter((message) => !elsewhere(message)) : messages;
}

/** What is left for the cards under a chat: everything but the approvals above its composer. */
export function belowTheChat(waiting: readonly Waiting[], threadId: string, messages: readonly Message[]): Waiting[] {
  const above = new Set(pendingApprovals([...messages]).map((pending) => pending.message.id));
  return waiting.filter((one) => !above.has(one.id) && !(one.kind === "fix" && one.item.kind === "question" && one.item.threadId === threadId));
}

const oneLine = (text: string) => plainPreviewText(text).replace(/\s+/g, " ").trim();

/** Who asks what about a piece of work, the same wherever it is said; null for work that was only given. */
export function workAskLine(item: BoardItem, ask: WorkAsk, bot: (id: string) => string | undefined): string | null {
  const last = item.handoff?.deliveries.at(-1), giver = bot(item.createdBy.id) ?? item.createdBy.name;
  if (ask === "review") return t("home.asksApproval", { name: last ? bot(last.by) ?? last.by : giver });
  if (ask === "returned") return t("inbox.work.changesBy", { name: last?.reviewer ?? giver });
  return null;
}

/** An approval asked for where it can't be answered from here. */
export const isApproval = (item: NeedsYouItem): boolean => item.kind === "question" && item.textCode === "chat.notice.approve";

export function fixLine(item: NeedsYouItem, bot: string, engine: (instanceId: string) => string | undefined): string {
  switch (item.kind) {
    case "signed-out": return t("inbox.fix.signedOut", { name: engine(item.instanceId) ?? bot });
    case "connection": return t("inbox.fix.connection", { app: item.app });
    case "out-of-credit": return t("inbox.fix.credit");
    case "question": case "message": return botLineText(item);
    case "usage-limit": case "place": return t("inbox.fix.bot", { bot });
  }
}

export function waitingLine(one: Waiting, names: { bot: (id: string) => string | undefined; engine: (instanceId: string) => string | undefined }): string {
  if (one.kind === "fix") return oneLine(fixLine(one.item, names.bot("botId" in one.item ? one.item.botId : one.item.botIds[0]!) ?? t("needsYou.aBot"), names.engine));
  if (one.kind === "work") {
    const { item, ask } = one;
    return workAskLine(item, ask, names.bot) ?? t(ask === "question" ? "teamList.waits.questionAbout" : "teamList.waits.assigned", { title: item.title });
  }
  const { row } = one, access = row.card?.accessRequest;
  if (access) return t("inbox.wants", { name: access.name, bot: access.botName });
  if (one.kind === "request") return oneLine(t("teamList.waits.request", { name: row.from.name, what: textOf(row) }));
  const text = oneLine(textOf(row));
  return row.card?.tool ? t("chat.notice.approve", { what: text }) : text;
}
