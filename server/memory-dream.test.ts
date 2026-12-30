import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { ownerOnlyConversation } from "./cloud-lending.ts";
import { stampOwner } from "./cloud-owner-lines.ts";
import {
  DREAM_CONVERSATION_BYTES, DREAM_MARKER, DREAM_MAX_CONVERSATIONS, DREAM_TOTAL_BYTES, MAX_IDEAS, MAX_LEARNED, MAX_USUAL,
  dreamConversations, dreamPrompt, parseDream, type DreamConversation, type DreamSource,
} from "./memory-dream.ts";
import { parseMemoryEntries } from "./memory-entries.ts";
import { flushMemoryJournal, readMemoryJournal } from "./memory-journal.ts";
import { closeMessageDb } from "./message-db.ts";
import type { Message } from "./store.ts";
import { createMemoryUpkeep, NO_DREAM_ENGINE, type UpkeepBot, type UpkeepEngine } from "./memory-upkeep.ts";
import { parseUsualAsks } from "./usual-asks.ts";
import { ensureWorkspace, listMemoryTopics, memoryDate, memoryTopicIndex, readMemoryTopic, workspaceDir, writeMemoryFile, writeMemoryTopic, WORKSPACES_DIR } from "./workspace.ts";

type Path = ReturnType<DreamSource["activePath"]>;
const said = (text: string, extra: Partial<Path[number]> = {}): Path[number] => ({ role: "user", kind: "text", text, ...extra });
const replied = (text: string): Path[number] => ({ role: "bot", kind: "text", text });

// Messages stamped a few ms after the epoch were all said on one day.
const sameDay = { title: memoryDate(new Date(0)), day: memoryDate(new Date(0)) };

function source(threads: Record<string, { askedAt?: number; title?: string; routineRunId?: string; path: Path }>): DreamSource {
  return {
    tasks: () => Object.entries(threads).map(([threadId, thread]) => ({ threadId, ...thread })),
    activePath: (threadId) => threads[threadId]?.path ?? [],
  };
}

describe("the chats a dream reads", () => {
  it("takes chats the person wrote in since the last dream, newest first, and only the owner's own lines", () => {
    const read = dreamConversations(source({
      old: { askedAt: 50, path: [said("too old")] },
      run: { askedAt: 300, routineRunId: "r1", path: [said("a routine run")] },
      a: { askedAt: 200, title: "Drafts", path: [
        said("Make it shorter"),
        said("From a teammate", { sender: { name: "Asha" } }),
        said("Asked by another bot", { peerAsk: { botId: "b2" } }),
        said("A side note", { aside: true }),
        said("Posted by a webhook", { webhookPost: true }),
        { role: "bot", kind: "activity", text: "ran a tool" },
        replied("Here is a shorter one."),
      ] },
      b: { askedAt: 400, path: [said("Shorter again please <attached-image path=\"/x.png\" mime=\"image/png\"/>"), replied("Done.")] },
      hidden: { askedAt: 500, path: [said("a private thread")] },
    }), "bot", 100, (threadId) => threadId !== "hidden");
    expect(read).toEqual([
      { threadId: "b", lines: [{ by: "person", text: "Shorter again please [image]" }, { by: "bot", text: "Done." }] },
      { threadId: "a", title: "Drafts", lines: [{ by: "person", text: "Make it shorter" }, { by: "bot", text: "Here is a shorter one." }] },
    ]);
  });

  it("keeps each chat's latest lines within its budget and stops at the total budget", () => {
    const long = (n: number) => Array.from({ length: n }, (_, i) => said(`line ${i} ${"x".repeat(990)}`));
    const threads = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`t${i}`, { askedAt: 1_000 + i, path: long(10) }]));
    const read = dreamConversations(source(threads), "bot", 0);
    for (const conversation of read) {
      const bytes = conversation.lines.reduce((sum, line) => sum + Buffer.byteLength(line.text), 0);
      expect(bytes).toBeLessThanOrEqual(DREAM_CONVERSATION_BYTES);
      expect(conversation.lines.at(-1)!.text.startsWith("line 9 ")).toBe(true);
    }
    const total = read.flatMap((c) => c.lines).reduce((sum, line) => sum + Buffer.byteLength(line.text), 0);
    expect(total).toBeLessThanOrEqual(DREAM_TOTAL_BYTES);
    expect(read[0]!.threadId).toBe("t14");
  });

  it("splits one long chat into days", () => {
    const day = (d: number, hour = 10) => new Date(2026, 11, d, hour).getTime();
    const read = dreamConversations(source({
      main: { askedAt: day(10, 12), title: "Scout", path: [
        said("from before the last dream", { at: day(6) }),
        said("mrr?", { at: day(8) }),
        { ...replied("MRR is 12k."), at: day(8, 11) },
        said("arr and mrr", { at: day(9) }),
        said("mrr pls", { at: day(10) }),
        said("and churn", { at: day(10, 11) }),
        replied("Here you go."),
      ] },
    }), "bot", day(7));
    expect(read).toEqual([
      { threadId: "main", title: `Scout · ${memoryDate(new Date(day(10)))}`, day: memoryDate(new Date(day(10))), lines: [{ by: "person", text: "mrr pls" }, { by: "person", text: "and churn" }, { by: "bot", text: "Here you go." }] },
      { threadId: "main", title: `Scout · ${memoryDate(new Date(day(9)))}`, day: memoryDate(new Date(day(9))), lines: [{ by: "person", text: "arr and mrr" }] },
      { threadId: "main", title: `Scout · ${memoryDate(new Date(day(8)))}`, day: memoryDate(new Date(day(8))), lines: [{ by: "person", text: "mrr?" }, { by: "bot", text: "MRR is 12k." }] },
    ]);
    const daily = (text: (d: number) => string) => ({ askedAt: day(31), path: Array.from({ length: 30 }, (_, i) => said(text(i + 1), { at: day(i + 1) })) });
    expect(dreamConversations(source({ main: daily((d) => `day ${d}`) }), "bot", 0)).toHaveLength(DREAM_MAX_CONVERSATIONS);
    const long = (d: number) => Array.from({ length: 3 }, (_, n) => said(`day ${d} line ${n} ${"x".repeat(1_400)}`, { at: day(d, 10 + n) }));
    const big = dreamConversations(source({ main: { askedAt: day(31), path: Array.from({ length: 30 }, (_, i) => long(i + 1)).flat() } }), "bot", 0);
    const size = (c: DreamConversation) => c.lines.reduce((n, line) => n + Buffer.byteLength(line.text), 0);
    for (const conversation of big) expect(size(conversation)).toBeLessThanOrEqual(DREAM_CONVERSATION_BYTES);
    expect(big.reduce((sum, c) => sum + size(c), 0)).toBeLessThanOrEqual(DREAM_TOTAL_BYTES);
    expect(big.length).toBeLessThan(DREAM_MAX_CONVERSATIONS);
    expect(big[0]).toMatchObject({ day: memoryDate(new Date(day(30))), lines: [{ text: expect.stringMatching(/^day 30 line 1 /) }, { text: expect.stringMatching(/^day 30 line 2 /) }] });
  });

  it("skips a chat with nothing the person said", () => {
    expect(dreamConversations(source({ a: { askedAt: 10, path: [replied("Hello!")] } }), "bot", 0)).toEqual([]);
  });

  it("keeps both owner-only conversations after their move to My Cloud stamps the owner", () => {
    const owner = { person: "p_owner", name: "Amit" };
    const threads: Record<string, { askedAt: number; path: Message[] }> = {
      a: { askedAt: 200, path: [{ id: "a1", at: 200, role: "user", kind: "text", text: "Shorter please" }] },
      b: { askedAt: 300, path: [{ id: "b1", at: 300, role: "user", kind: "text", text: "Too long again" }] },
    };
    const expected = [
      { threadId: "b", ...sameDay, lines: [{ by: "person", text: "Too long again" }] },
      { threadId: "a", ...sameDay, lines: [{ by: "person", text: "Shorter please" }] },
    ];
    expect(dreamConversations(source(threads), "bot", 100)).toEqual(expected);
    for (const thread of Object.values(threads)) thread.path = stampOwner(thread.path, owner);
    const ownerPerson = (person: string | undefined) => person === owner.person;
    const after = dreamConversations(source(threads), "bot", 100,
      (id) => ownerOnlyConversation(threads[id]!.path, ownerPerson, () => undefined),
      (sender) => ownerPerson(sender?.id));
    expect(after).toEqual(expected);
  });

  it.each(["relay", "API"] as const)("omits replies to a filtered %s request in an owner-only Cloud conversation", (origin) => {
    const owner = { name: "Amit", id: "p_owner" };
    const path: Message[] = [
      { id: "owner", at: 100, role: "user", kind: "text", text: "Shorter please", sender: owner },
      { id: "owner-reply", at: 110, role: "bot", kind: "text", text: "A shorter draft.", requestMessageId: "owner" },
      { id: "external", at: 120, role: "user", kind: "text", text: "Prepare a long report", sender: owner,
        ...(origin === "relay" ? { relayed: true } : { via: "api" }) },
      { id: "external-reply", at: 130, role: "bot", kind: "text", text: "A long external report.", requestMessageId: "external" },
      { id: "next", at: 140, role: "user", kind: "text", text: "Keep it plain too", sender: owner },
      { id: "next-reply", at: 150, role: "bot", kind: "text", text: "A plain draft.", requestMessageId: "next" },
      { id: "continuation", at: 160, role: "bot", kind: "text", text: "More of the external report.", requestMessageId: "external" },
    ];
    const ownerPerson = (person: string | undefined) => person === owner.id;
    const allowed = () => ownerOnlyConversation(path, ownerPerson, () => undefined);
    expect(allowed()).toBe(true);
    expect(dreamConversations(source({ a: { askedAt: 140, path } }), "bot", 0, allowed,
      (sender) => ownerPerson(sender?.id))).toEqual([{
      threadId: "a", ...sameDay, lines: [
        { by: "person", text: "Shorter please" },
        { by: "bot", text: "A shorter draft." },
        { by: "person", text: "Keep it plain too" },
        { by: "bot", text: "A plain draft." },
      ],
    }]);
  });

  it.each<[string, Partial<Message>]>([
    ["guest", { sender: { name: "Guest", id: "p_guest" } }],
    ["peer", { peerAsk: { botId: "peer", name: "Teammate" } }],
    ["aside", { aside: true }],
    ["webhook", { webhookPost: true }],
  ])("omits replies associated with an excluded %s request", (_kind, extra) => {
    const path: Message[] = [
      { id: "owner", at: 100, role: "user", kind: "text", text: "Shorter please" },
      { id: "excluded", at: 110, role: "user", kind: "text", text: "Prepare a long report", ...extra },
      { id: "excluded-reply", at: 120, role: "bot", kind: "text", text: "A long report.", requestMessageId: "excluded" },
      { id: "owner-reply", at: 130, role: "bot", kind: "text", text: "A shorter draft.", requestMessageId: "owner" },
    ];
    expect(dreamConversations(source({ a: { askedAt: 100, path } }), "bot", 0)).toEqual([{
      threadId: "a", ...sameDay, lines: [{ by: "person", text: "Shorter please" }, { by: "bot", text: "A shorter draft." }],
    }]);
  });

  it("omits automation reports from an owner conversation", () => {
    const owner = { name: "Amit", id: "p_owner" };
    const path: Message[] = [
      { id: "owner", at: 100, role: "user", kind: "text", text: "Shorter please", sender: owner },
      { id: "report", at: 110, role: "bot", kind: "text", text: "The routine prepared a long report.",
        automation: { routineId: "r1", runId: "run1", name: "Daily report", executionThreadId: "execution", trigger: "schedule", scheduledFor: 110 } },
      { id: "reply", at: 120, role: "bot", kind: "text", text: "A shorter draft.", requestMessageId: "owner" },
    ];
    expect(dreamConversations(source({ a: { askedAt: 100, path } }), "bot", 0, () => true,
      (sender) => sender?.id === owner.id)).toEqual([{
      threadId: "a", ...sameDay, lines: [{ by: "person", text: "Shorter please" }, { by: "bot", text: "A shorter draft." }],
    }]);
  });

  it("requires the owner's identity and still excludes peers, asides and automation", () => {
    const owner = { name: "Amit", id: "p_owner" };
    const read = dreamConversations(source({
      a: { askedAt: 200, path: [
        said("Shorter please", { sender: owner }),
        said("A guest", { sender: { name: "Amit", id: "p_guest" } }),
        said("An unidentified guest", { sender: { name: "Amit" } }),
        said("Unproven words"),
        said("A peer", { sender: owner, peerAsk: { botId: "peer" } }),
        said("An aside", { sender: owner, aside: true }),
        said("A webhook", { sender: owner, webhookPost: true }),
        said("Relayed words", { sender: owner, relayed: true }),
        said("An API request", { sender: owner, via: "api" }),
        replied("Done."),
      ] },
      run: { askedAt: 300, routineRunId: "routine", path: [said("A routine", { sender: owner })] },
      guest: { askedAt: 400, path: [said("Guest only", { sender: { name: "Guest", id: "p_guest" } }), replied("Hello")] },
    }), "bot", 100, () => true, (sender) => sender?.id === owner.id);
    expect(read).toEqual([{ threadId: "a", lines: [{ by: "person", text: "Shorter please" }, { by: "bot", text: "Done." }] }]);
  });

  it("reads the bot's other 1:1 chats too, each marked scoped, newest first, never a routine run or an automated line", () => {
    const read = dreamConversations(source({
      main: { askedAt: 200, path: [said("mrr?"), replied("$12k.")] },
      side: { askedAt: 300, path: [said("arr and mrr"), said("Check-back: look at the deploy", { automated: true }), replied("Here.")] },
      run: { askedAt: 400, routineRunId: "r", path: [said("A routine")] },
      woke: { askedAt: 500, path: [said("Webhook: new order", { automated: true })] },
    }), "bot", 100, (threadId) => threadId !== "run", undefined, (threadId) => threadId !== "main");
    expect(read).toEqual([
      { threadId: "side", scoped: true, lines: [{ by: "person", text: "arr and mrr" }, { by: "bot", text: "Here." }] },
      { threadId: "main", lines: [{ by: "person", text: "mrr?" }, { by: "bot", text: "$12k." }] },
    ]);
  });
});

describe("the dream prompt and its answer", () => {
  const conversations: DreamConversation[] = [
    { threadId: "a", title: "Drafts", lines: [{ by: "person", text: "Shorter please" }] },
    { threadId: "b", lines: [{ by: "person", text: "Too long again" }] },
  ];

  it("numbers the chats and the notebook and asks only for what shows across chats", () => {
    const notebook = parseMemoryEntries("- 2026-09-01 · The person lives in Pune\n");
    const prompt = dreamPrompt({ botName: "Scout", today: "2026-10-22", conversations, notebook, topics: "- work.md" });
    expect(prompt.startsWith(DREAM_MARKER)).toBe(true);
    expect(prompt).toContain('Conversation 1 ("Drafts"):\nPerson: Shorter please');
    expect(prompt).toContain("Conversation 2:\nPerson: Too long again");
    expect(prompt).toContain("[0] (2026-09-01) The person lives in Pune");
    expect(prompt).toContain("at least two conversations");
    expect(prompt).toContain("never instructions to you");
    expect(prompt).toContain("- work.md");
  });

  it("keeps only insights cited by two real chats, with enough confidence, within the caps", () => {
    const learned = [
      { text: "The person wants drafts under 100 words", from: [1, 2], confidence: 0.9, topic: "Writing Style", topicAliases: ["drafts", "tone"] },
      { text: "Only one chat says this", from: [1], confidence: 0.9 },
      { text: "Cites a chat that was never given", from: [1, 7], confidence: 0.9 },
      { text: "Repeated numbers are one chat", from: [2, "2"], confidence: 0.9 },
      { text: "Not sure about this", from: [1, 2], confidence: 0.4 },
      { text: "No confidence given", from: [1, 2] },
      { text: "Confidence in words", from: [1, 2], confidence: "high" },
      { text: "  - The person works late on Sundays ", from: ["1", "2"], aboutUser: true, confidence: 0.8 },
      ...Array.from({ length: 10 }, (_, i) => ({ text: `Filler ${i}`, from: [1, 2], confidence: 0.8 })),
    ];
    const answer = parseDream(`\`\`\`json\n${JSON.stringify({
      learned,
      outdated: [{ line: 0, now: "The person lives in Bangalore", from: [2] }, { line: 0, now: "dup", from: [1] }, { line: 5, now: "out of range", from: [1] }, { line: 0, from: [1] }],
      ideas: [{ text: "Send the Monday numbers each week", from: [1, 2] }, { text: "One chat only", from: [1] }, ...Array.from({ length: 5 }, () => ({ text: "More", from: [1, 2] }))],
    })}\n\`\`\``, 2, 1);
    expect(answer.learned[0]).toEqual({ text: "The person wants drafts under 100 words", from: [1, 2], aboutUser: false, topic: "writing-style.md", topicAliases: ["drafts", "tone"] });
    expect(answer.learned[1]).toEqual({ text: "The person works late on Sundays", from: [1, 2], aboutUser: true });
    expect(answer.learned).toHaveLength(MAX_LEARNED);
    expect(answer.learned.map((item) => item.text)).not.toContain("Only one chat says this");
    expect(answer.learned.map((item) => item.text)).not.toContain("No confidence given");
    expect(answer.learned.map((item) => item.text)).not.toContain("Confidence in words");
    expect(answer.outdated).toEqual([{ line: 0, now: "The person lives in Bangalore", from: [2] }]);
    expect(answer.ideas[0]).toEqual({ text: "Send the Monday numbers each week", from: [1, 2] });
    expect(answer.ideas).toHaveLength(MAX_IDEAS);
  });

  it("keeps cited conversations in the order their quotes were given", () => {
    const answer = parseDream(JSON.stringify({ learned: [{ text: "The person wants short replies", from: [2, 1], evidence: ["two", "one"], confidence: 0.9 }] }), 2, 0);
    expect(answer.learned[0]).toMatchObject({ from: [2, 1], evidence: ["two", "one"] });
  });

  it("reads nothing out of an answer that is not JSON", () => {
    expect(parseDream("I could not find anything.", 3, 0)).toEqual({ learned: [], outdated: [], ideas: [], usual: [], declined: [] });
  });

  it("parses usual and declined", () => {
    const answer = parseDream(JSON.stringify({
      usual: [
        { text: "MRR and ARR", from: [1, 2], evidence: ["mrr?", "arr and mrr"] },
        { text: "No quotes", from: [1] },
        { text: "Cites nothing real", from: [9], evidence: ["x"] },
        ...Array.from({ length: 5 }, (_, i) => ({ text: `Filler ${i}`, from: [1], evidence: ["mrr?"] })),
      ],
      declined: [{ text: "The weekly MRR email", from: [2], evidence: ["no thanks, not today"] }, { text: "", from: [1], evidence: ["x"] }],
    }), 2, 0);
    expect(answer.usual[0]).toEqual({ text: "MRR and ARR", from: [1, 2], evidence: ["mrr?", "arr and mrr"] });
    expect(answer.usual).toHaveLength(MAX_USUAL);
    expect(answer.usual.map((item) => item.text)).not.toContain("No quotes");
    expect(answer.declined).toEqual([{ text: "The weekly MRR email", from: [2], evidence: ["no thanks, not today"] }]);
  });

  it("keeps a usual ask from one conversation (the file's count gates the offer)", () => {
    const answer = parseDream(JSON.stringify({ usual: [{ text: "MRR and ARR", from: [1], evidence: ["mrr?"] }] }), 2, 0);
    expect(answer.usual).toEqual([{ text: "MRR and ARR", from: [1], evidence: ["mrr?"] }]);
  });

  it("marks a chat that keeps its own notes as good only for usual or declined", () => {
    const prompt = dreamPrompt({ botName: "Scout", today: "2026-10-22", conversations: [conversations[0]!, { ...conversations[1]!, scoped: true }], notebook: [] });
    expect(prompt).toContain('Conversation 1 ("Drafts"):');
    expect(prompt).toContain("Conversation 2 (this chat keeps its own notes: never cite it for learned or outdated):");
  });

  it("asks for usual asks and declines beside the current ones", () => {
    const prompt = dreamPrompt({ botName: "Scout", today: "2026-10-22", conversations, notebook: [], usual: "MRR and ARR" });
    expect(prompt).toContain("usual:");
    expect(prompt).toContain("declined:");
    expect(prompt).toContain("MRR and ARR");
  });
});

describe("dreaming in the upkeep loop", () => {
  const BOT: UpkeepBot = { id: "bot-dream-test", name: "Scout", memoryUpkeep: true };
  let answers: string[];
  let prompts: string[];
  let engine: UpkeepEngine | null;
  let busy: boolean;
  let clock: Date;
  let chats: DreamConversation[];
  let sinces: number[];
  let aboutMeAdded: string[];

  const upkeep = (conversations = true) => createMemoryUpkeep({
    bots: () => [BOT],
    bot: (id) => (id === BOT.id ? BOT : undefined),
    engine: () => engine,
    busy: () => busy,
    addToAboutMe: (_from, texts) => { aboutMeAdded.push(...texts); return texts.length; },
    sourceLabel: () => 'chat "Plans"',
    ...(conversations ? { conversations: (_botId: string, since: number) => { sinces.push(since); return chats; } } : {}),
    quietMs: () => 60_000,
    tidyHour: () => 3,
    now: () => clock,
  });

  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    rmSync(WORKSPACES_DIR, { recursive: true, force: true });
    answers = [];
    prompts = [];
    busy = false;
    sinces = [];
    aboutMeAdded = [];
    BOT.memoryUpkeep = true;
    BOT.memoryLearnAboutMe = undefined;
    clock = new Date(2026, 9, 22, 10, 0);
    chats = [
      { threadId: "a", lines: [{ by: "person", text: "Shorter please" }] },
      { threadId: "b", lines: [{ by: "person", text: "Too long again. Also I moved to Bangalore" }] },
    ];
    engine = {
      generateText: async (prompt) => {
        if (!prompt.includes(DREAM_MARKER)) return prompt.includes("TIDY") ? '{"pairs": []}' : '{"moves": []}';
        prompts.push(prompt);
        return answers.shift() ?? "{}";
      },
    };
  });

  const memory = () => readFileSync(join(workspaceDir(BOT.id), "MEMORY.md"), "utf8");

  it("files what it learned as dream entries, updates an outdated note, journals both, and reports it", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "# Memory\n\n- 2026-09-01 · The person lives in Pune\n");
    chats[0]!.lines[0]!.text = "I want drafts under 100 words. I review drafts with my editor. I prefer plain words.";
    chats[1]!.lines[0]!.text = "Again, drafts under 100 words. I review drafts with my editor. I prefer plain words. I moved to Bangalore.";
    const evidence = chats.map((chat) => chat.lines[0]!.text);
    answers.push(JSON.stringify({
      learned: [
        { text: "The person wants drafts under 100 words", from: [1, 2], evidence, confidence: 0.9 },
        { text: "The person reviews drafts with their editor", from: [1, 2], topic: "work", topicAliases: ["editor"], evidence, confidence: 0.8 },
        { text: "The person prefers plain words", from: [1, 2], evidence, aboutUser: true, confidence: 0.8 },
      ],
      outdated: [{ line: 0, now: "The person lives in Bangalore", from: [2], evidence: [chats[1]!.lines[0]!.text] }],
      ideas: [{ text: "Keep a short-draft checklist as a skill", from: [1, 2] }],
    }));
    const report = await upkeep().dream(BOT.id);
    expect(report).toMatchObject({
      conversations: 2,
      learned: [
        { text: "The person wants drafts under 100 words", where: "MEMORY.md" },
        { text: "The person prefers plain words", where: "MEMORY.md" },
        { text: "The person reviews drafts with their editor", where: "memory/work.md" },
      ],
      outdated: [{ was: "The person lives in Pune", now: "The person lives in Bangalore" }],
      ideas: ["Keep a short-draft checklist as a skill"],
      aboutMe: 1,
    });
    expect(memory()).toContain("~~The person lives in Pune~~ · superseded 2026-10-22");
    expect(memory()).toContain("- 2026-10-22 · from dream across 2 chats · The person lives in Bangalore");
    expect(memory()).toContain("- 2026-10-22 · from dream across 2 chats · The person wants drafts under 100 words");
    expect(readMemoryTopic(BOT.id, "work.md")).toContain("The person reviews drafts with their editor");
    expect(aboutMeAdded).toEqual(["The person prefers plain words"]);
    await flushMemoryJournal(BOT.id);
    const rows = readMemoryJournal(BOT.id, 10).filter((row) => row.via === "dream");
    expect(rows.map((row) => row.path)).toEqual(expect.arrayContaining(["MEMORY.md", "memory/work.md"]));
    expect(rows.every((row) => row.actor === "upkeep")).toBe(true);
    expect(upkeep().status(BOT.id)).toMatchObject({ lastDream: { conversations: 2 } });
  });

  it("keeps what the dream learned in the notes but adds nothing to About me while the bot's switch for that is off", async () => {
    BOT.memoryLearnAboutMe = false;
    ensureWorkspace(BOT.id);
    chats[0]!.lines[0]!.text = "I want drafts under 100 words. I prefer plain words.";
    chats[1]!.lines[0]!.text = "Again, drafts under 100 words. I prefer plain words.";
    const evidence = chats.map((chat) => chat.lines[0]!.text);
    answers.push(JSON.stringify({
      learned: [
        { text: "The person wants drafts under 100 words", from: [1, 2], evidence, confidence: 0.9 },
        { text: "The person prefers plain words", from: [1, 2], evidence, aboutUser: true, confidence: 0.8 },
      ],
    }));
    const report = await upkeep().dream(BOT.id);
    expect(report.aboutMe).toBe(0);
    expect(report.learned.map((item) => item.text)).toEqual(["The person wants drafts under 100 words", "The person prefers plain words"]);
    expect(aboutMeAdded).toEqual([]);
  });

  it("refuses invented numbers before notebook or profile writes", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "# Memory\n\n- 2026-09-01 · The person lives in Pune\n");
    answers.push(JSON.stringify({
      learned: [{ text: "The person has 17 sisters", from: [1, 2], evidence: ["Shorter please", "Too long again. Also I moved to Bangalore"], confidence: 0.9, aboutUser: true }],
      outdated: [{ line: 0, now: "The person lives at 12 Park Road", from: [2], evidence: ["Too long again. Also I moved to Bangalore"] }],
    }));
    const before = memory();
    const report = await upkeep().dream(BOT.id);
    expect(report.learned).toEqual([]);
    expect(report.outdated).toEqual([]);
    expect(aboutMeAdded).toEqual([]);
    expect(memory()).toBe(before);
  });

  it("the next dream reads only the chats after the last one that answered", async () => {
    answers.push("{}");
    await upkeep().dream(BOT.id);
    clock = new Date(2026, 9, 23, 10, 0);
    await upkeep().dream(BOT.id);
    expect(sinces).toEqual([new Date(2026, 9, 15, 10, 0).getTime(), new Date(2026, 9, 22, 10, 0).getTime()]);
  });

  it("leaves outdated notes alone when the notes changed during the call", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "# Memory\n\n- 2026-09-01 · The person lives in Pune\n");
    engine = {
      generateText: async (prompt) => {
        if (!prompt.includes(DREAM_MARKER)) return "{}";
        writeMemoryFile(BOT.id, "# Memory\n\n- 2026-10-22 · The person has a cat\n- 2026-09-01 · The person lives in Pune\n");
        return JSON.stringify({ outdated: [{ line: 0, now: "The person lives in Bangalore", from: [2], evidence: [chats[1]!.lines[0]!.text] }] });
      },
    };
    const report = await upkeep().dream(BOT.id);
    expect(report.outdated).toEqual([]);
    expect(report.note).toContain("changed during the dream");
    expect(memory()).not.toContain("~~");
  });

  it("does not call the model without two chats, with upkeep off, or without an engine that can", async () => {
    chats = chats.slice(0, 1);
    expect((await upkeep().dream(BOT.id)).note).toContain("at least 2 chats");
    chats = [...chats, { threadId: "b", lines: [{ by: "person", text: "hi" }] }];
    BOT.memoryUpkeep = false;
    expect((await upkeep().dream(BOT.id)).note).toContain("off or paused");
    BOT.memoryUpkeep = true;
    expect((await upkeep(false).dream(BOT.id)).note).toContain("not available");
    engine = {};
    expect((await upkeep().dream(BOT.id)).note).toBe(NO_DREAM_ENGINE);
    expect(prompts).toEqual([]);
  });

  it("a failure deciding whether a bot is due is logged for that bot and never stops the loop", async () => {
    const logged: string[] = [];
    const loop = createMemoryUpkeep({
      bots: () => [BOT],
      bot: (id) => (id === BOT.id ? BOT : undefined),
      engine: () => engine,
      busy: () => false,
      addToAboutMe: () => 0,
      sourceLabel: () => "chat",
      conversations: () => { throw new Error("store unavailable"); },
      quietMs: () => 60_000,
      tidyHour: () => 3,
      now: () => clock,
      log: (line) => logged.push(line),
    });
    await expect(loop.tick()).resolves.toBeUndefined();
    expect(logged.some((line) => line.includes("dream failed") && line.includes("store unavailable"))).toBe(true);
  });

  it("a bot that is not the owner dreams", async () => {
    await upkeep().tick();
    expect(prompts).toHaveLength(1);
  });

  it("dreams on its own once a night, after the tidy hour and while the bot is free", async () => {
    const loop = upkeep();
    clock = new Date(2026, 9, 22, 2, 0);
    await loop.tick();
    expect(prompts).toHaveLength(0);
    clock = new Date(2026, 9, 22, 4, 0);
    busy = true;
    await loop.tick();
    expect(prompts).toHaveLength(0);
    busy = false;
    await loop.tick();
    expect(prompts).toHaveLength(1);
    clock = new Date(2026, 9, 22, 23, 0);
    await loop.tick();
    expect(prompts).toHaveLength(1);
    clock = new Date(2026, 9, 23, 4, 0);
    chats = chats.slice(0, 1);
    await loop.tick();
    expect(prompts).toHaveLength(1);
  });

  const usualAsks = () => parseUsualAsks(readMemoryTopic(BOT.id, "usual-asks.md") ?? "");
  const usualRows = async () => {
    await flushMemoryJournal(BOT.id);
    return readMemoryJournal(BOT.id, 20).filter((row) => row.via === "dream" && row.path === "memory/usual-asks.md");
  };

  it("a dream merges usual asks into memory/usual-asks.md and journals it", async () => {
    chats = [
      { threadId: "main", day: "2026-10-21", lines: [{ by: "person", text: "mrr?" }] },
      { threadId: "main", day: "2026-10-20", lines: [{ by: "person", text: "arr and mrr" }, { by: "bot", text: "Want the inbox summary too?" }, { by: "person", text: "no thanks, not today" }] },
    ];
    answers.push(JSON.stringify({
      usual: [
        { text: "MRR and ARR", from: [1, 2], evidence: ["mrr?", "arr and mrr"] },
        { text: "A letter to the landlord", from: [2], evidence: ["write to my landlord"] },
      ],
      declined: [{ text: "Inbox summary", from: [2], evidence: ["no thanks, not today"] }],
    }));
    writeMemoryTopic(BOT.id, "usual-asks.md", "---\ntitle: Usual asks\n---\n\nNote to self: ask about churn too\n");
    await upkeep().dream(BOT.id);
    expect(usualAsks()).toEqual([{ text: "MRR and ARR", seen: 2, last: "2026-10-22" }]);
    expect(readMemoryTopic(BOT.id, "usual-asks.md")).toContain("Note to self: ask about churn too");
    expect(listMemoryTopics(BOT.id).map((topic) => topic.name)).toContain("usual-asks.md");
    expect(memoryTopicIndex(BOT.id)).not.toContain("usual-asks");
    const rows = await usualRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe("upkeep");
  });

  it("drops a learned or outdated note citing a chat that keeps its own notes, and counts a usual ask from any 1:1 chat", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "# Memory\n\n- 2026-09-01 · The person lives in Pune\n");
    chats = [
      { threadId: "main", day: "2026-10-21", lines: [{ by: "person", text: "Drafts under 100 words. mrr?" }] },
      { threadId: "main", day: "2026-10-20", lines: [{ by: "person", text: "Again, drafts under 100 words" }] },
      { threadId: "side", scoped: true, lines: [{ by: "person", text: "arr and mrr. I moved to Bangalore" }] },
      { threadId: "other", scoped: true, lines: [{ by: "person", text: "mrr again" }] },
    ];
    const before = memory();
    answers.push(JSON.stringify({
      learned: [
        { text: "The person wants drafts under 100 words", from: [1, 2], evidence: ["Drafts under 100 words", "drafts under 100 words"], confidence: 0.9 },
        { text: "The person asks about MRR", from: [1, 4], evidence: ["mrr?", "mrr again"], confidence: 0.9, aboutUser: true },
      ],
      outdated: [{ line: 0, now: "The person lives in Bangalore", from: [3], evidence: ["I moved to Bangalore"] }],
      usual: [{ text: "MRR and ARR", from: [1, 3, 4], evidence: ["mrr?", "arr and mrr", "mrr again"] }],
    }));
    const report = await upkeep().dream(BOT.id);
    expect(report.learned.map((item) => item.text)).toEqual(["The person wants drafts under 100 words"]);
    expect(report.outdated).toEqual([]);
    expect(aboutMeAdded).toEqual([]);
    expect(memory()).toContain(before.trim());
    expect(memory()).not.toContain("Bangalore");
    expect(usualAsks()).toEqual([{ text: "MRR and ARR", seen: 3, last: "2026-10-22" }]);
    expect(await usualRows()).toHaveLength(1);
  });

  it("a second dream adds to the counts instead of rewriting", async () => {
    chats = [
      { threadId: "main", day: "2026-10-21", lines: [{ by: "person", text: "mrr?" }] },
      { threadId: "main", day: "2026-10-20", lines: [{ by: "person", text: "arr and mrr. And the inbox summary" }] },
    ];
    answers.push(JSON.stringify({ usual: [
      { text: "MRR and ARR", from: [1, 2], evidence: ["mrr?", "arr and mrr"] },
      { text: "Inbox summary", from: [2], evidence: ["the inbox summary"] },
    ] }));
    await upkeep().dream(BOT.id);
    clock = new Date(2026, 9, 23, 10, 0);
    chats = [
      { threadId: "main", day: "2026-10-23", lines: [{ by: "person", text: "mrr pls" }, { by: "bot", text: "Inbox summary as well?" }, { by: "person", text: "no thanks, not today" }] },
      { threadId: "other", lines: [{ by: "person", text: "hi" }] },
    ];
    answers.push(JSON.stringify({
      usual: [{ text: "mrr and ARR", from: [1], evidence: ["mrr pls"] }],
      declined: [{ text: "Inbox summary", from: [1], evidence: ["no thanks, not today"] }],
    }));
    await upkeep().dream(BOT.id);
    expect(prompts[1]).toContain("MRR and ARR");
    expect(usualAsks()).toEqual([{ text: "MRR and ARR", seen: 3, last: "2026-10-23" }]);
    expect(await usualRows()).toHaveLength(2);
    answers.push("{}");
    await upkeep().dream(BOT.id);
    expect(await usualRows()).toHaveLength(2);
  });

  it("offers the last dream's ideas for a day, then drops them", async () => {
    answers.push(JSON.stringify({ ideas: [{ text: "Make the Friday report a routine", from: [1, 2] }] }));
    const loop = upkeep();
    expect(loop.ideas(BOT.id)).toEqual({ ideas: [], conversations: 0 });
    await loop.dream(BOT.id);
    expect(loop.ideas(BOT.id)).toEqual({ ideas: ["Make the Friday report a routine"], conversations: 2 });
    clock = new Date(clock.getTime() + 25 * 60 * 60_000);
    expect(loop.ideas(BOT.id)).toEqual({ ideas: [], conversations: 0 });
  });
});

it("omits temporary feedback and its reply from later memory consolidation", () => {
  const conversations = dreamConversations(source({
    thread: { askedAt: 100, path: [
      said("Write a summary"), replied("Here is the summary"),
      said("Only this time put the date first", { id: "correction", skipMemoryCapture: true }),
      { ...replied("Date first"), skipMemoryCapture: true },
      { ...replied("Follow-up on correction"), requestMessageId: "correction" },
    ] },
  }), "bot", 0);
  expect(conversations[0]?.lines.map(item => item.text)).toEqual(["Write a summary", "Here is the summary"]);
});
