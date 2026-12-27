import { describe, expect, it } from "vitest";

import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import { createHeldLines } from "./room-holds-host.ts";

const bot = (id: string, name: string) => ({ id, name, color: "blue" }) as BotRecord;

function room(defaultResponder: GroupRecord["defaultResponder"]) {
  const bots = [bot("triage", "Prod triage"), bot("books", "Books")];
  let group = { id: "room", memberIds: ["triage", "books"], defaultResponder } as GroupRecord;
  const rows: Message[] = [];
  let paused = true, count = 0;
  const store = {
    bot: (id: string) => bots.find((one) => one.id === id),
    group: () => group,
    patchGroup: (_id: string, patch: Partial<GroupRecord>) => { group = { ...group, ...patch }; return group; },
    activePath: () => rows,
    appendMessage: (_thread: string, message: Omit<Message, "id" | "at">) => { const row = { ...message, id: `m${count += 1}`, at: count } as Message; rows.push(row); return row; },
  } as unknown as Store;
  const held = createHeldLines({ store, holds: { roomLine: (id) => (paused ? `${store.bot(id)!.name} is paused.` : null) }, language: () => "en" });
  return {
    say: (text: string) => store.appendMessage("t", { role: "user", kind: "text", text }).id,
    answer: (id: string, text: string) => store.appendMessage("t", { role: "bot", kind: "text", text, from: { botId: id, name: "", color: "blue" } }),
    skip: (id: string) => held("room", "t", store.bot(id)!, "m1"),
    lines: () => rows.flatMap((row) => (row.tool ? [`${row.from?.botId}: ${row.tool.name}`] : [])),
    hold: (id: string) => { group = { ...group, holds: { [id]: { at: 1 } } }; },
    resume: () => { paused = false; },
    group: () => group, rows,
  };
}
const PAUSED = "triage: notice: Prod triage is paused.";

describe("a paused bot in a group", () => {
  it("says so once for each message that calls it, on a row that stands for the missing answer", () => {
    const chat = room({ kind: "mentions" });
    chat.say("@Prod triage look at this");
    chat.skip("triage");
    chat.skip("triage");
    expect(chat.lines()).toEqual([PAUSED]);
    expect(chat.rows.at(-1)!.tool).toMatchObject({ ok: false });
    chat.say("@Prod triage and this");
    chat.skip("triage");
    expect(chat.lines()).toEqual([PAUSED, PAUSED]);
  });

  it("says so when another bot calls it", () => {
    const chat = room({ kind: "mentions" });
    chat.say("@Books check the total");
    chat.answer("books", "@Prod triage has the numbers");
    chat.skip("triage");
    expect(chat.lines()).toEqual([PAUSED]);
  });

  it("says nothing as a bot that only listens, and once in a row as the bot that answers by default", () => {
    const listening = room({ kind: "auto" });
    listening.say("good morning");
    listening.skip("triage");
    expect(listening.lines()).toEqual([]);

    const answering = room({ kind: "member", botId: "triage" });
    for (const text of ["good morning", "anyone?"]) { answering.say(text); answering.skip("triage"); }
    expect(answering.lines()).toEqual([PAUSED]);
  });

  it("says nothing once it is resumed", () => {
    const chat = room({ kind: "mentions" });
    chat.say("@Prod triage look at this");
    chat.resume();
    chat.skip("triage");
    expect(chat.lines()).toEqual([]);
  });

  it("keeps the line of a bot someone held in this group, and the message it missed", () => {
    const chat = room({ kind: "mentions" });
    chat.hold("triage");
    chat.say("@Prod triage look at this");
    chat.skip("triage");
    chat.skip("triage");
    expect(chat.lines()).toHaveLength(1);
    expect(chat.lines()[0]).not.toBe(PAUSED);
    expect(chat.group().heldMessages).toEqual({ triage: [{ threadId: "t", messageId: "m1" }] });
  });
});
