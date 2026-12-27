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
const list = (over: Partial<WaitingInput> = {}) => waitingOn({ view: inboxView(), needsYou: [], work: [], you: "me", resting: new Set(), held: new Set(), ...over });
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

  it("leaves out what a paused bot asked, until it is resumed", () => {
    const over = { needsYou: [signedOut], work: [work(), work({ threadId: "q", state: "needs_person", holder: { botId: "help", since: 1 }, question: { person: "me", text: "Which?" } as never })] };
    const left = (...held: string[]) => list({ ...over, held: new Set(held) }).map((one) => one.id);
    expect(left()).toEqual(expect.arrayContaining([questionRow.id, "q", "work", "signed-out:out"]));
    expect(left("help"), "Scout is signed out too, and still runs").toEqual(expect.arrayContaining(["work", "signed-out:out"]));
    expect(left("help")).not.toContain("q");
    expect(left("help", "scout")).not.toContain("signed-out:out");
    expect(left(questionRow.from.botId!)).not.toContain(questionRow.id);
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

  it("holds every open question, wherever its line is in the chat", () => {
    const view = inboxView([questionRow, words, messageRow]);
    expect(below([line(words), line(questionRow)], { view })).toEqual([questionRow.id, "line-words"]);
    expect(below([line(words), said, line(questionRow), line(messageRow)], { view })).toEqual([questionRow.id, "line-words"]);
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
    const chat = [approvalRow, questionRow].map(line);
    const above = withoutWorkNews(chat).map((one) => one.id);
    expect(above).toEqual([approvalRow.id]);
    expect([...above, ...below(chat, over)].sort()).toEqual(list(over).map((one) => one.id).sort());
  });
});

describe("what has a card of its own under the chat", () => {
  it("is no line in it while it is open, and one again once answered", () => {
    const open = line(questionRow), answered = { ...open, card: { ...open.card!, answered: "Pricing" } } as Message;
    expect(withoutWorkNews([said, open])).toEqual([said]);
    expect(withoutWorkNews([said, answered])).toEqual([said, answered]);
    expect(withoutWorkNews([line(approvalRow)]), "an approval stands above the composer").toHaveLength(1);
    const access = { ...answered, card: { ...answered.card!, answered: "Allow", accessRequest: { name: "Bob Chen", botName: "Payroll", email: "b", botId: "p" } } } as Message;
    expect(withoutWorkNews([said, access]), "\"You chose: Allow\" says nothing without its question").toEqual([said]);
    const own = { ...open, inbox: undefined } as Message;
    expect(withoutWorkNews([own]), "MausBot's own question").toEqual([own]);
  });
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
    expect(says({ view: inboxView([access]) })).toBe("Bob Chen wants to use Payroll");
    expect(says({ view: inboxView([questionRow]) })).toBe("Which landing page should I rewrite?");
    expect(says({ view: inboxView([{ ...approvalRow, text: "rm -rf\n./build" }]) })).toBe("Approve: rm -rf ./build");
    expect(says({ view: inboxView([notice]), resting: new Set(["launch"]) })).toBe("Helpdesk needs you: To run the test charges.");
    expect(says({ view: null, needsYou: [signedOut] })).toBe("Claude is signed out");
    expect(says({ view: null, work: [work()] })).toBe("Work for you: Send the pricing");
    const flow = work().handoff!, delivery = { by: "Bob Chen", at: 1, text: "Here", reviewer: "Ada Reyes", feedback: "Shorter" };
    expect(says({ view: null, work: [work({ handoff: { ...flow, phase: "returned", deliveries: [delivery] } })] })).toBe("Ada Reyes asked for changes");
    expect(says({ view: null, work: [work({ handoff: { ...flow, phase: "review", deliveries: [delivery] } })] })).toBe("Bob Chen asked for your approval");
    expect(says({ view: null, work: [work({ state: "needs_person", question: { person: "me", text: "Which?" } as never })] })).toBe('Question about "Send the pricing"');
  });
});
