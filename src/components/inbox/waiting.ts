import type { BoardItem } from "../../../shared/board";
import type { InboxRow, InboxView } from "../../../shared/inbox";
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
  | { kind: "work"; id: string; at: number; item: BoardItem };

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
  /** The conversations that rest on a person right now. */
  resting: ReadonlySet<string>;
}

/** Everything that waits on the person, the newest first, each thing once. MausBot's row counts these and its chat shows
 * these, so the two can't disagree. */
export function waitingOn({ view, needsYou, work, you, resting }: WaitingInput): Waiting[] {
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
  for (const item of work) if (workAsk(item, you) && !threads.has(item.threadId)) list.push({ kind: "work", id: item.threadId, at: item.updatedAt, item });
  return list.sort((a, b) => b.at - a.at);
}

/** A chat's lines without the news that a piece of work is the person's: its card says that. */
export function withoutWorkNews(messages: Message[]): Message[] {
  return messages.some((message) => message.inbox?.work) ? messages.filter((message) => !message.inbox?.work) : messages;
}

/** How many lines of news may come after an ask that is still at hand in the chat. */
const PASSED = 2;

/** What is left for the card under a chat: everything but the asks its last lines hold with their own answers, and the
 * approvals above its composer. */
export function belowTheChat(waiting: readonly Waiting[], threadId: string, messages: readonly Message[]): Waiting[] {
  const asks = new Set(waiting.flatMap((one) => (one.kind === "ask" ? [one.id] : [])));
  const answered = new Set(pendingApprovals([...messages]).map((pending) => pending.message.id));
  for (let index = messages.length - 1, passed = 0; index >= 0 && messages[index]!.inbox && passed <= PASSED; index -= 1) {
    if (asks.has(messages[index]!.id)) answered.add(messages[index]!.id);
    else passed += 1;
  }
  return waiting.filter((one) => !answered.has(one.id) && !(one.kind === "fix" && one.item.kind === "question" && one.item.threadId === threadId));
}

const oneLine = (text: string) => plainPreviewText(text).replace(/\s+/g, " ").trim();

const WORK_LINE = { assigned: "teamList.waits.assigned", returned: "teamList.waits.returned", review: "teamList.waits.review", question: "teamList.waits.question" } as const;

/** A thing to fix in a few words; `bot` is the first bot it stops. */
export function fixLine(item: NeedsYouItem, bot: string, engine: (instanceId: string) => string | undefined): string {
  switch (item.kind) {
    case "signed-out": return t("inbox.fix.signedOut", { name: engine(item.instanceId) ?? bot });
    case "connection": return t("inbox.fix.connection", { app: item.app });
    case "out-of-credit": return t("inbox.fix.credit");
    case "question": case "message": return botLineText(item);
    case "usage-limit": case "place": return t("inbox.fix.bot", { bot });
  }
}

/** One waiting thing in its own words, on one line. */
export function waitingLine(one: Waiting, names: { bot: (id: string) => string | undefined; engine: (instanceId: string) => string | undefined }): string {
  if (one.kind === "fix") return oneLine(fixLine(one.item, names.bot("botId" in one.item ? one.item.botId : one.item.botIds[0]!) ?? t("needsYou.aBot"), names.engine));
  if (one.kind === "work") return t(WORK_LINE[one.item.state === "needs_person" ? "question" : one.item.handoff?.phase === "review" ? "review" : one.item.handoff?.phase === "returned" ? "returned" : "assigned"], { title: one.item.title });
  const { row } = one, access = row.card?.accessRequest;
  if (access) return t("teamList.waits.access", { name: access.name, bot: access.botName });
  if (one.kind === "request") return oneLine(t("teamList.waits.request", { name: row.from.name, what: textOf(row) }));
  const text = oneLine(textOf(row));
  return row.card?.tool ? t("chat.notice.approve", { what: text }) : text;
}
