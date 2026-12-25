import { describe, expect, it } from "vitest";

import type { BoardItem } from "../../../shared/board";
import type { InboxRow } from "../../../shared/inbox";
import type { NeedsYouItem } from "../../../shared/today";
import type { Message } from "@/state/store";
import { approvalRow, INBOX_NOW, inboxView, messageRow, questionRow, reportRow, settledRow } from "@/testing/inbox-fixture";
import { asMessage } from "./inbox-answer";
import { belowTheChat, waitingLine, waitingOn, withoutWorkNews, workAsk, type WaitingInput } from "./waiting";

const work = (over: Partial<BoardItem> = {}): BoardItem => ({
  threadId: "work", groupId: "g", title: "Send the pricing", state: "ready", needs: [], labels: {}, attempts: 0, createdAt: 1, updatedAt: INBOX_NOW - 1,
  createdBy: { kind: "person", id: "olive", name: "Olive Park" }, forPerson: { key: "me", name: "Ada" }, handoff: { target: { kind: "person", key: "me", name: "Ada" }, review: true, phase: "assigned", deliveries: [] }, ...over,
});
const notice: InboxRow = { id: "line-secret", kind: "notice", tab: "info", unread: true, at: INBOX_NOW - 5, from: { name: "Helpdesk", botId: "help" }, origin: { botId: "help", threadId: "launch", groupId: "g", title: "Launch week", messageId: "m" }, text: "To run the test charges." };
const signedOut: NeedsYouItem = { kind: "signed-out", id: "out", at: 5, instanceId: "claude", botIds: ["help", "scout"] };
const list = (over: Partial<WaitingInput> = {}) => waitingOn({ view: inboxView(), needsYou: [], work: [], you: "me", resting: new Set(), ...over });
const line = (row: InboxRow): Message => ({ ...asMessage(row), inbox: { kind: row.kind, from: row.from } }) as Message;
const said = { id: "said", role: "user", kind: "text", text: "thanks", at: 1 } as Message;
const names = { bot: (id: string) => ({ help: "Helpdesk" } as Record<string, string>)[id], engine: () => "Claude" };

describe("what waits on the person", () => {
  it("never counts news", () => {
    expect(list().map((one) => one.id)).toEqual([approvalRow.id, questionRow.id]);
    expect(list({ view: inboxView([messageRow, reportRow, settledRow]) })).toEqual([]);
    expect(list({ view: null })).toEqual([]);
  });

  it("counts a password asked for in a shared conversation while that conversation rests on them", () => {
    const view = inboxView([notice]);
    expect(list({ view })).toEqual([]);
    expect(list({ view, resting: new Set(["launch"]) }).map((one) => one.kind)).toEqual(["request"]);
  });

  it("counts each thing once, whichever way it is told", () => {
    const again: NeedsYouItem = { kind: "question", id: "q", at: 9, botId: "scout", threadId: "scout-main", text: "Which landing page?" };
    const own: NeedsYouItem = { ...again, id: "own", threadId: "mine" };
    const asked = work({ threadId: "scout-main", state: "needs_person", question: { person: "me", text: "Which?" } as never });
    expect(list({ needsYou: [again, own, signedOut], work: [asked, work()] }).map((one) => one.id)).toEqual(["work", approvalRow.id, questionRow.id, "question:own", "signed-out:out"]);
  });

  it("counts work until they say yes to it, and work back for their approval", () => {
    const handoff = work().handoff!;
    expect(workAsk(work(), "me")).toBe("assigned");
    expect(workAsk(work({ handoff: { ...handoff, phase: "accepted" } }), "me")).toBeNull();
    expect(workAsk(work({ handoff: { ...handoff, phase: "review" } }), "me")).toBe("review");
    expect(workAsk(work({ handoff: { ...handoff, phase: "returned" } }), "me")).toBe("returned");
    expect(workAsk(work({ handoff: undefined }), "me")).toBe("assigned");
    expect(workAsk(work({ state: "done" }), "me")).toBeNull();
    expect(workAsk(work(), "bob")).toBeNull();
    expect(workAsk(work({ forPerson: undefined }), null)).toBeNull();
  });
});

describe("what is left for the card under the chat", () => {
  const below = (messages: Message[], over: Partial<WaitingInput> = {}) => belowTheChat(list(over), "inbox", messages).map((one) => one.id);
  const words: InboxRow = { ...questionRow, id: "line-words", at: questionRow.at - 1, origin: undefined };

  it("leaves out an ask the last lines still hold, news after it or not", () => {
    const view = inboxView([questionRow, words, messageRow]);
    expect(below([line(words), line(questionRow)], { view })).toEqual([]);
    expect(below([line(words), said, line(questionRow), line(messageRow)], { view })).toEqual(["line-words"]);
    expect(below([line(questionRow), line(words), line(messageRow), line(reportRow), line(settledRow)], { view })).toEqual([questionRow.id, "line-words"]);
  });

  it("leaves an approval to the composer wherever it is in the chat, and shows it when the chat doesn't hold it", () => {
    const view = inboxView([approvalRow]);
    expect(below([line(approvalRow), said], { view })).toEqual([]);
    expect(below([said], { view })).toEqual([approvalRow.id]);
  });

  it("holds everything while nothing has arrived in the chat", () => {
    const view = { botId: null, threadId: null, rows: [], anchor: null };
    expect(below([], { view, needsYou: [signedOut], work: [work()] })).toEqual(["work", "signed-out:out"]);
  });

  it("accounts for every counted thing, above or below", () => {
    const over = { view: inboxView([approvalRow, questionRow, words]), needsYou: [signedOut], work: [work()] };
    const above = [approvalRow, questionRow];
    expect([...above.map((row) => row.id), ...below(above.map(line), over)].sort()).toEqual(list(over).map((one) => one.id).sort());
  });
});

describe("news that a piece of work is yours", () => {
  it("is left to the work's own card", () => {
    const news = { ...said, id: "news", role: "bot", inbox: { kind: "message", work: true, from: { name: "Launch week" } } } as Message;
    expect(withoutWorkNews([said, news, line(messageRow)]).map((one) => one.id)).toEqual(["said", messageRow.id]);
    const plain = [said, line(messageRow)];
    expect(withoutWorkNews(plain), "the same list while there is none").toBe(plain);
  });
});

describe("one waiting thing in its own words", () => {
  const says = (over: Partial<WaitingInput>) => waitingLine(list(over)[0]!, names);
  it("says who asks for what", () => {
    const access: InboxRow = { ...questionRow, card: { ...questionRow.card!, options: ["Allow", "Not now"], accessRequest: { name: "Bob Chen", botName: "Payroll", email: "b", botId: "p" } as never } };
    expect(says({ view: inboxView([access]) })).toBe("Bob Chen asks to chat with Payroll");
    expect(says({ view: inboxView([questionRow]) })).toBe("Which landing page should I rewrite?");
    expect(says({ view: inboxView([{ ...approvalRow, text: "rm -rf\n./build" }]) })).toBe("Approve: rm -rf ./build");
    expect(says({ view: inboxView([notice]), resting: new Set(["launch"]) })).toBe("Helpdesk needs you: To run the test charges.");
    expect(says({ view: null, needsYou: [signedOut] })).toBe("Claude is signed out");
    expect(says({ view: null, work: [work()] })).toBe("Work for you: Send the pricing");
  });
});
