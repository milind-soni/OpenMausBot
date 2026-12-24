import { describe, expect, it, vi } from "vitest";
import { blockerQuestions, stillOpen, type BlockerSources } from "./meeting-blocker-sources.ts";
import type { Message } from "./store.ts";

function widget(id: string, kind = "answer"): Message {
  return { id, role: "bot", at: 4, kind: "widget", widget: { v: 1, root: {
    type: "Card", id: "n1", title: "Choice for our next meeting", children: [
      { id: "q", type: "Text", value: "Which project comes first?" },
      { id: "r", type: "Row", children: ["Design", "Code"].map(label => ({
        id: label, type: "Button", label, onClickAction: { type: kind, payload: { text: "private payload" } },
      })) },
    ],
  } } };
}
function fixture() {
  const threads: Record<string, Message[]> = {
    rocket: [widget("w1")], tango: [widget("w2", "message")], pepper: [widget("w3", "open_thread")],
    hidden: [widget("w4")], closed: [widget("w5"), { id: "user", role: "user", kind: "text", text: "Code", at: 5 }],
    question: [{ id: "q", kind: "options", role: "bot", at: 9, card: { requestId: "req", title: "A decision", subtitle: "Which branch?", options: ["main", "release"], requestType: "question" } }],
  };
  const sources: BlockerSources = {
    cards: () => [{ threadId: "question", botId: "r", messageId: "q", copyOf: null }],
    work: () => ["rocket","tango","pepper","hidden","closed"].map(threadId => ({ threadId, botId: threadId[0]! })),
    reads: id => id !== "hidden", owner: id => id === "question" ? "r" : id[0],
    messages: vi.fn(id => threads[id]!), redact: value => value,
  };
  return { threads, sources };
}

describe("questions a meeting can take from other chats", () => {
  it("reads the choices in order without using widget actions or revealing the next bot's private payloads", () => {
    const { sources, threads } = fixture();
    const qs = blockerQuestions(sources, ["t", "r", "p", "h", "c"]);
    expect(qs.map(q => [q.botId, q.question, q.choices])).toEqual([
      ["t", "Which project comes first?", ["Design", "Code"]],
      ["r", "Which branch?", ["main", "release"]],
      ["r", "Which project comes first?", ["Design", "Code"]],
    ]);
    expect(JSON.stringify(qs)).not.toContain("private payload");
    expect(sources.messages).not.toHaveBeenCalledWith("hidden");
    expect(stillOpen(sources, qs[0]!)).toBe(true);
    threads.tango![0]!.widget!.rev = 1;
    expect(stillOpen(sources, qs[0]!)).toBe(false);
    threads.question![0]!.card!.answered = "answered";
    expect(stillOpen(sources, qs[1]!)).toBe(false);
  });

  it("never turns a permission, a multi-select, a copy or a settled question into a spoken choice", () => {
    const { threads, sources } = fixture();
    const card = threads.question![0]!.card!;
    for (const extra of [{ tool: "Shell" }, { requestType: "permission" as const }, { requestType: undefined }, { stopped: true }, { expired: true }, { dismissed: true },
      { questionRequest: { version: 1 as const, questions: [{ question: "Select", options: [], multiSelect: true }] } }]) {
      threads.question![0]!.card = { ...card, ...extra };
      expect(blockerQuestions({ ...sources, work: () => [] }, ["r"])).toEqual([]);
    }
    threads.question![0]!.card = card;
    expect(blockerQuestions({ ...sources, cards: () => sources.cards().map(c => ({ ...c, copyOf: "another" })), work: () => [] }, ["r"])).toEqual([]);
    threads.rocket![0]!.widget!.settled = { ref: "x", label: "Design", tone: "submit", at: 5 };
    expect(blockerQuestions({ ...sources, cards: () => [] }, ["r"])).toEqual([]);
  });

  it("keeps a hidden or superseded label out of an answer and considers just the latest widget in a thread", () => {
    const { threads, sources } = fixture();
    const old = widget("old");
    old.at = 2;
    threads.rocket!.unshift(old);
    const only = { ...sources, cards: () => [] };
    expect(blockerQuestions(only, ["r"]).map(q => q.source.messageId)).toEqual(["w1"]);
    expect(blockerQuestions({ ...only, redact: value => value.replace("Design", "[secret]") }, ["r"])).toEqual([]);
    threads.rocket![1]!.widget!.settled = { ref: "x", label: "Code", tone: "submit", at: 5 };
    expect(blockerQuestions(only, ["r"])).toEqual([]);
  });
});
