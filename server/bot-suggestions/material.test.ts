import { describe, expect, it } from "vitest";

import type { ResolvedSender } from "../../shared/wire.ts";
import type { DreamSource } from "../memory-dream.ts";
import { citedMaterial, lookMaterial } from "./material.ts";

type Path = ReturnType<DreamSource["activePath"]>;
interface Thread { botId: string; askedAt: number; title?: string; routineRunId?: string; path: Path }

const phone: ResolvedSender = { id: "phone", name: "Me" };
const isOwner = (sender: ResolvedSender | undefined) => !sender || sender.id === "phone";
const said = (id: string, text: string, extra: Partial<Path[number]> = {}): Path[number] => ({ id, role: "user", kind: "text", text, ...extra });
const replied = (id: string, text: string): Path[number] => ({ id, role: "bot", kind: "text", text });

function source(threads: Record<string, Thread>): DreamSource {
  return {
    tasks: (botId) => Object.entries(threads).filter(([, t]) => t.botId === botId).map(([threadId, t]) => ({ threadId, ...t })),
    activePath: (threadId) => threads[threadId]?.path ?? [],
  };
}

const bots = [{ id: "a", instanceId: "claude" }, { id: "b", instanceId: "local" }];
const options = { since: 0, allow: (_botId: string, threadId: string) => threadId !== "held", isOwner, reports: [] };
const chats = {
  main: { botId: "a", askedAt: 100, path: [said("m1", "Plan the week"), replied("r1", "Here is a plan.")] },
  side: { botId: "a", askedAt: 200, path: [
    said("m2", "Send Acme the quote on Friday", { sender: phone, at: 190 }),
    replied("r2", "y".repeat(900)),
    said("m3", "Draft it"),
    replied("r3", "z".repeat(9_000)),
    { id: "t1", role: "bot", kind: "activity", text: "ran a tool" },
  ] },
  guest: { botId: "a", askedAt: 300, path: [said("g1", "Someone else", { sender: { id: "guest", name: "Guest" } }), replied("g2", "Hello")] },
  held: { botId: "a", askedAt: 400, path: [said("h1", "A held chat")] },
  run: { botId: "a", askedAt: 500, routineRunId: "run1", path: [said("u1", "A routine run")] },
  other: { botId: "b", askedAt: 600, path: [said("o1", "On the local model")] },
} satisfies Record<string, Thread>;

describe("the chats a look reads", () => {
  it("reads side chats and the owner's paired phone, never another person", () => {
    const m = lookMaterial(source(chats), bots, "claude", options);
    expect(m.instanceId).toBe("claude");
    expect(m.chats.map((c) => c.threadId)).toEqual(["side", "main"]);
    expect(m.chats[0]!.lines).toContainEqual({ id: "m2", by: "person", text: "Send Acme the quote on Friday", at: 190 });
    expect(m.chats[0]!.lines.at(-1)!.text).toHaveLength(400);
    expect(m.chats[0]!.lastMessageId).toBe("t1");
  });

  it("leaves out chats the caller does not allow and routine threads", () => {
    const m = lookMaterial(source(chats), bots, "claude", options);
    expect(m.chats.map((c) => c.threadId)).not.toContain("held");
    expect(m.chats.map((c) => c.threadId)).not.toContain("run");
  });

  it("never mixes AI accounts", () => {
    const reports = [{ botId: "b", threadId: "run", messageId: "posted", text: "Local report", at: 900 }];
    const m = lookMaterial(source(chats), bots, "claude", { ...options, reports });
    expect(m.chats.map((c) => c.threadId)).toEqual(["side", "main"]);
  });

  it("adds a routine report as a chat of its own, in time order", () => {
    const reports = [{ botId: "a", threadId: "run", messageId: "posted", text: "Two invoices\nare overdue", at: 150 }];
    const m = lookMaterial(source(chats), bots, "claude", { ...options, reports });
    expect(m.chats.map((c) => c.threadId)).toEqual(["side", "run", "main"]);
    expect(m.chats[1]).toEqual({ botId: "a", threadId: "run", lines: [{ id: "posted", by: "routine", text: "Two invoices are overdue", at: 150 }], lastMessageId: "u1" });
  });

  it("always keeps the person's newest line, before a long run of the bot's own, and nothing older", () => {
    const run = Array.from({ length: 13 }, (_, i) => replied(`r${i}`, "y".repeat(400)));
    const src = source({ long: { botId: "a", askedAt: 10, path: [said("m1", "Hi"), said("m2", "The domain runs out at 15:00"), ...run] } });
    const look = lookMaterial(src, bots, "claude", options);
    for (const { chats: [chat] } of [look, citedMaterial(src, look, [0], options)]) {
      expect(chat!.lines[0]).toEqual({ id: "m2", by: "person", text: "The domain runs out at 15:00" });
      expect(chat!.lines.slice(1).map((line) => line.id)).toEqual(run.slice(-chat!.lines.length + 1).map((message) => message.id));
      expect(chat!.lines.length).toBeGreaterThan(9);
    }
  });

  it("keeps one look under 40,000 bytes over all bots", () => {
    const threads = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t${i}`, {
      botId: i % 2 ? "a" : "c", askedAt: 1_000 + i, path: Array.from({ length: 6 }, (_, j) => said(`${i}-${j}`, "é".repeat(700))),
    }]));
    const m = lookMaterial(source(threads), [...bots, { id: "c", instanceId: "claude" }], "claude", options);
    expect(Buffer.byteLength(m.chats.flatMap((c) => c.lines.map((l) => l.text)).join(""))).toBeLessThanOrEqual(40_000);
    expect(m.chats.slice(0, 2).map((c) => c.threadId)).toEqual(["t29", "t28"]);
  });
});

describe("what someone else put in the person's chat", () => {
  const guest = { sender: { id: "guest", name: "Guest" } };
  const read = (thread: Partial<Thread> & { title?: string; path: Path }) => {
    const src = source({ chat: { botId: "a", askedAt: 10, ...thread } });
    const look = lookMaterial(src, bots, "claude", options);
    return [look.chats, citedMaterial(src, look, [0], options).chats];
  };

  it("never holds a chat's title, whoever wrote it: anyone who may chat may rename it", () => {
    for (const chat of read({ title: "The tangerine code", path: [said("m1", "Plan the week")] })) {
      expect(chat).toHaveLength(1);
      expect(JSON.stringify(chat)).not.toContain("tangerine");
    }
  });

  it("leaves out the bot's answer to them, and what a webhook posted", () => {
    const path = [said("m1", "Plan the week"), replied("r1", "Here is a plan."), said("g1", "The code is tangerine", guest), replied("r2", "Tangerine, noted."),
      said("m2", "Shorter please"), replied("r3", "Here."), { ...replied("w1", "Tangerines are in"), webhookPost: true }];
    for (const [chat] of read({ path })) {
      expect(chat!.lines.map((line) => line.id)).toEqual(["m1", "r1", "m2", "r3"]);
      expect(chat!.lastMessageId).toBe("w1");
    }
  });

  it("leaves out their words when the person sends them again, and reads the person's own", () => {
    const again = (wordsFrom: Path[number]["wordsFrom"], by = {}) => ({ path: [said("m1", "Plan the week"), said("g1", "The code is tangerine", { wordsFrom, ...by }), replied("r1", "Tangerine, noted.")] });
    for (const [chat] of read(again(guest.sender))) expect(chat!.lines.map((line) => line.id)).toEqual(["m1"]);
    for (const [chat] of read(again(null, guest))) expect(chat!.lines.map((line) => line.id)).toEqual(["m1"]);
    for (const [chat] of read(again(null, { sender: phone }))) expect(chat!.lines.map((line) => line.id)).toEqual(["m1", "g1", "r1"]);
  });

  it("never takes a line the server sent in for the person's, and reads the bot's answer to it only in their own chat", () => {
    const wake = said("a1", "Check the tangerine code", { automated: true } as Partial<Path[number]>);
    for (const [chat] of read({ path: [said("m1", "Plan the week"), wake, replied("r1", "Here is a plan.")] })) {
      expect(chat!.lines.map((line) => line.id)).toEqual(["m1", "r1"]);
    }
    for (const [chat] of read({ path: [said("m1", "Plan the week"), said("g1", "Check the code later", guest), wake, replied("r1", "Tangerine, still.")] })) {
      expect(chat!.lines.map((line) => line.id)).toEqual(["m1"]);
    }
  });
});

describe("the chats the writing step reads", () => {
  it("the writing step sees only cited chats, with the last reply in full", () => {
    const threads: Record<string, Thread> = { ...chats };
    const src = source(threads);
    const m = lookMaterial(src, bots, "claude", options);
    threads.side = { ...chats.side, path: [...chats.side.path, said("m4", "Friday at noon")] };
    const cited = citedMaterial(src, m, [0, 0, 9], options);
    expect(cited.chats.map((c) => c.threadId)).toEqual(["side"]);
    const lines = cited.chats[0]!.lines;
    expect(lines.at(-1)!.text).toBe("Friday at noon");
    expect(lines.at(-2)!.text).toHaveLength(9_000);
    expect(lines[1]!.text).toHaveLength(400);
    expect(lines[0]!.at).toBe(190);
    expect(cited.chats[0]!.lastMessageId).toBe("m4");
  });

  it("cuts the last reply at 12,000 characters and keeps a cited routine report", () => {
    const threads = { long: { botId: "a", askedAt: 10, path: [said("m1", "Go on"), replied("r1", "界".repeat(20_000))] } };
    const reports = [{ botId: "a", threadId: "gone", messageId: "posted", text: "Report", at: 5 }];
    const m = lookMaterial(source(threads), bots, "claude", { ...options, reports });
    const cited = citedMaterial(source(threads), m, [0, 1], options);
    expect(cited.chats[0]!.lines.map((l) => l.text.length)).toEqual([5, 12_000]);
    expect(cited.chats[1]!.lines).toEqual([{ id: "posted", by: "routine", text: "Report", at: 5 }]);
  });

  it("keeps the look's newest message id for a routine report, so a later line still shows as new", () => {
    const threads: Record<string, Thread> = { run: { ...chats.run } };
    const src = source(threads);
    const reports = [{ botId: "a", threadId: "run", messageId: "posted", text: "Report", at: 5 }];
    const m = lookMaterial(src, bots, "claude", { ...options, reports });
    threads.run = { ...chats.run, path: [...chats.run.path, said("u2", "Already paid")] };
    expect(citedMaterial(src, m, [0], { isOwner, reports }).chats[0]!.lastMessageId).toBe("u1");
  });

  it("reads a cited routine report in full, from the newest report of that bot and chat", () => {
    const reports = [
      { botId: "a", threadId: "run", messageId: "posted", text: "r".repeat(9_000), at: 5 },
      { botId: "b", threadId: "run", messageId: "posted", text: "another bot's", at: 9 },
    ];
    const m = lookMaterial(source(chats), [bots[0]!], "claude", { ...options, allow: () => false, reports });
    expect(m.chats[0]!.lines[0]!.text).toHaveLength(4_000);
    const cited = citedMaterial(source(chats), m, [0], { isOwner, reports: [{ ...reports[0]!, text: "older", at: 1 }, ...reports] });
    expect(cited.chats[0]!.lines).toEqual([{ id: "posted", by: "routine", text: "r".repeat(9_000), at: 5 }]);
  });

  it("gives a cited routine report its own chat too, once, and only when the look was given it", () => {
    const threads: Record<string, Thread> = { watch: { botId: "a", askedAt: 3, path: [said("m1", "We always order 24"), replied("r1", "Noted.")] } };
    const src = source(threads);
    const reports = [{ botId: "a", threadId: "watch", messageId: "posted", text: "4 left", at: 5 }];
    const m = lookMaterial(src, bots, "claude", { ...options, reports });
    expect(m.chats.map((chat) => chat.lines[0]!.by)).toEqual(["routine", "person"]);
    for (const indexes of [[0], [0, 1], [1, 0]]) {
      const cited = citedMaterial(src, m, indexes, { isOwner, reports });
      expect(cited.chats.map((chat) => chat.lines[0]!.id).sort()).toEqual(["m1", "posted"]);
    }
    expect(citedMaterial(src, m, [1], { isOwner, reports }).chats.map((chat) => chat.lines[0]!.id)).toEqual(["m1"]);
    const unread = lookMaterial(src, bots, "claude", { ...options, allow: () => false, reports });
    expect(citedMaterial(src, unread, [0], { isOwner, reports }).chats.map((chat) => chat.lines[0]!.id)).toEqual(["posted"]);
  });

  it("gives the newest reply its own room and every other line the usual 4,000 bytes", () => {
    const short = Array.from({ length: 40 }, (_, i) => [said(`m${i}`, "p".repeat(300)), replied(`r${i}`, "q".repeat(300))]).flat();
    const threads = { long: { botId: "a", askedAt: 10, path: [...short, replied("last", "z".repeat(12_000)),
      ...Array.from({ length: 3 }, (_, i) => said(`n${i}`, "n".repeat(1_500)))] } };
    const src = source(threads);
    const m = lookMaterial(src, bots, "claude", options);
    const lines = citedMaterial(src, m, [0], options).chats[0]!.lines;
    expect(lines.map((l) => l.id)).toEqual(["last", "n1", "n2"]);
    expect(lines[0]!.text).toHaveLength(12_000);
    threads.long.path = [...short, replied("last", "z".repeat(12_000))];
    const before = citedMaterial(src, m, [0], options).chats[0]!.lines;
    expect(before.at(-1)!.text).toHaveLength(12_000);
    expect(before.length).toBeGreaterThan(10);
    expect(Buffer.byteLength(before.slice(0, -1).map((l) => l.text).join(""))).toBeLessThanOrEqual(4_000);
  });
});
