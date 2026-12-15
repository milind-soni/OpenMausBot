import { describe, expect, it } from "vitest";

import { cleanSuggestion, cleanSuggestions, lastExchange, type SuggestionRow } from "./suggested-reply.ts";

const ask = (id: string, text: string, extra: Partial<SuggestionRow> & Record<string, unknown> = {}): SuggestionRow => ({ id, role: "user", kind: "text", text, ...extra });
const reply = (id: string, text: string, extra: Record<string, unknown> = {}): SuggestionRow => ({ id, role: "bot", kind: "text", text, ...extra });
const step = (id: string): SuggestionRow => ({ id, role: "bot", kind: "activity" });
const LONG = "I drafted the email to the team and saved it in your drafts folder.";

describe("lastExchange", () => {
  it("is the person's last message and the bot's finished reply, ignoring older turns and the work in between", () => {
    const rows = [ask("u0", "older question"), reply("b0", "an older answer that is long enough"), ask("u1", "Draft the email"), step("s1"), reply("b1", LONG), step("s2")];
    expect(lastExchange(rows)).toEqual({ ask: "Draft the email", askId: "u1", reply: LONG, replyId: "b1" });
  });

  it("has nothing while the bot has not answered the newest message", () => {
    expect(lastExchange([ask("u0", "hi"), reply("b0", LONG), ask("u1", "and then?")])).toBeNull();
    expect(lastExchange([ask("u1", "and then?"), step("s1")])).toBeNull();
    expect(lastExchange([])).toBeNull();
  });

  it("has nothing when the reply ends in a card, choice or approval", () => {
    expect(lastExchange([ask("u", "go"), reply("b", LONG), { id: "o", role: "bot", kind: "options" }])).toBeNull();
    expect(lastExchange([ask("u", "go"), reply("b", LONG, { card: { requestId: "r" } })])).toBeNull();
    expect(lastExchange([ask("u", "go"), reply("b", LONG, { setupChoices: ["a", "b"] })])).toBeNull();
    expect(lastExchange([ask("u", "go"), reply("b", LONG), { id: "w", role: "bot", kind: "widget" }])).toBeNull();
  });

  it("has nothing after a trivial reply or an automated ask", () => {
    expect(lastExchange([ask("u", "send it"), reply("b", "Done.")])).toBeNull();
    expect(lastExchange([ask("u", "daily brief", { automated: { kind: "routine" } }), reply("b", LONG)])).toBeNull();
    expect(lastExchange([ask("u", "check this", { peerAsk: { botId: "b2", name: "Rex" } }), reply("b", LONG)])).toBeNull();
    expect(lastExchange([ask("u", "go"), reply("b", LONG, { stoppedBy: "person" })])).toBeNull();
  });

  it("keeps a short reply that asks something, since a quick answer is what helps there", () => {
    expect(lastExchange([ask("u", "ask me apples or oranges"), reply("b", "Apples or oranges?")])).toEqual({ ask: "ask me apples or oranges", askId: "u", reply: "Apples or oranges?", replyId: "b" });
    expect(lastExchange([ask("u", "send it"), reply("b", "Sent. Anything else?")])?.replyId).toBe("b");
  });

  it("keeps the end of a very long reply", () => {
    const long = `${"start ".repeat(1_000)}the end`;
    const found = lastExchange([ask("u", "write a lot"), reply("b", long)]);
    expect(found?.reply.endsWith("the end")).toBe(true);
    expect(found!.reply.length).toBeLessThanOrEqual(3_001);
  });
});

describe("cleanSuggestion", () => {
  it("keeps one short plain line", () => {
    expect(cleanSuggestion("Send it to Priya too")).toBe("Send it to Priya too");
    expect(cleanSuggestion("\"Send it to Priya too\"\n\nThis is a good next step.")).toBe("Send it to Priya too");
    expect(cleanSuggestion("Suggestion: Make it shorter")).toBe("Make it shorter");
    expect(cleanSuggestion("- Make it shorter")).toBe("Make it shorter");
  });

  it("drops NONE, empty and long answers", () => {
    expect(cleanSuggestion("NONE")).toBeNull();
    expect(cleanSuggestion("  \n ")).toBeNull();
    expect(cleanSuggestion(null)).toBeNull();
    expect(cleanSuggestion("word ".repeat(20))).toBeNull();
  });

  it("drops the model's own lead-in instead of showing it as the person's message", () => {
    expect(cleanSuggestion("我这边的任务已经做完了，归档是用户自己的，不需要我再动。用户最可能的下一句：")).toBeNull();
    expect(cleanSuggestion("The person would most likely say:")).toBeNull();
    expect(cleanSuggestion("Here is the next message:\nSend it to Priya too")).toBeNull();
  });
});

describe("cleanSuggestions", () => {
  it("reads one suggestion per line, without the model's numbering", () => {
    expect(cleanSuggestions("1. Book it\n2. Not now\n3) Ask Priya", 3)).toEqual(["Book it", "Not now", "Ask Priya"]);
  });

  it("drops repeats, whatever their case, and keeps at most count", () => {
    expect(cleanSuggestions("- Yes\n- yes\n- No", 3)).toEqual(["Yes", "No"]);
    expect(cleanSuggestions("A\nB\nC\nD", 2)).toEqual(["A", "B"]);
  });

  it("drops NONE, a lead-in ending in a colon, and a line too long to be a message", () => {
    expect(cleanSuggestions("NONE", 3)).toEqual([]);
    expect(cleanSuggestions("Here are some options:\nBook it", 3)).toEqual(["Book it"]);
    expect(cleanSuggestions(`${"word ".repeat(20).trim()}\nBook it`, 3)).toEqual(["Book it"]);
    expect(cleanSuggestions(null, 3)).toEqual([]);
  });

  it("reads one line exactly as cleanSuggestion does, so the computer's single suggestion is unchanged", () => {
    expect(cleanSuggestions("NONE\nNo natural follow-up here.", 1)).toEqual([]);
    expect(cleanSuggestions("Here is the next message:\nSend it to Priya too", 1)).toEqual([]);
    expect(cleanSuggestions("Send it to Priya too", 1)).toEqual(["Send it to Priya too"]);
  });

  it("stops at NONE, so nothing the model wrote after giving up is offered", () => {
    expect(cleanSuggestions("Book it\nNONE\nNo natural follow-up here.", 3)).toEqual(["Book it"]);
  });
});
