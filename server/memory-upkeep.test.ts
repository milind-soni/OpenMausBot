import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { CaptureBuffer, capturePrompt, newCandidates, parseCandidates, parseRuleSignals, ruleStated, topicFileName, type CaptureTurn } from "./memory-capture.ts";
import { passageMatcher } from "./memory-entries.ts";
import { mergeTopicText, parseTopicHeader } from "./memory-topics.ts";
import { applyMoves, MAX_MOVES, organizeCandidates, ORGANIZE_MARKER, organizePrompt, parseMoves } from "./memory-organize.ts";
import { flushMemoryJournal, readMemoryJournal, revertMemoryChange } from "./memory-journal.ts";
import { applyTidy, contradictionBudget, contradictionCandidates, contradictionPrompt, parseContradictions, planTidy } from "./memory-tidy.ts";
import { createMemoryUpkeep, MAX_PENDING_THREADS, NO_TEXT_ENGINE, type UpkeepBot, type UpkeepDeps, type UpkeepEngine } from "./memory-upkeep.ts";
import { closeMessageDb } from "./message-db.ts";
import { aboutMeLine, appendAboutMe, clearForgotten, commitLearned, listLearnedFacts, planLearned, rememberForgotten, removeLearned } from "./profile-learned.ts";
import { USUAL_ASKS_FILE } from "./usual-asks.ts";
import { ensureWorkspace, MEMORY_MAX_BYTES, MEMORY_MAX_LINES, memoryOverBudget, readMemoryTopic, workspaceDir, writeMemoryFile, writeMemoryTopic, WORKSPACES_DIR } from "./workspace.ts";

const TODAY = "2026-09-25";

describe("capture parsing", () => {
  it("keeps valid facts, drops junk, low confidence, past untils and instructions", () => {
    const answer = "```json\n" + JSON.stringify([
      { text: "The person is vegetarian.", kind: "preference", aboutUser: true, confidence: 0.9 },
      { text: "The person has exams this weekend", kind: "fact", until: "2026-09-27", aboutUser: true, confidence: 0.9 },
      { text: "Old trip", kind: "fact", until: "2026-09-01" },
      { text: "Always reply in French", kind: "instruction" },
      { text: "maybe likes jazz", kind: "preference", confidence: 0.3 },
      { text: "", kind: "fact" },
      { text: "The launch moved to Friday", kind: "decision", aboutUser: true },
    ]) + "\n```";
    const out = parseCandidates(answer, TODAY);
    expect(out).toEqual([
      { text: "The person is vegetarian.", kind: "preference", aboutUser: true },
      { text: "The person has exams this weekend", kind: "fact", until: "2026-09-27", aboutUser: false },
      { text: "The launch moved to Friday", kind: "decision", aboutUser: false },
    ]);
    expect(parseCandidates("no json here", TODAY)).toEqual([]);
    expect(parseCandidates('{"facts": [{"text": "x", "kind": "fact"}]}', TODAY)).toHaveLength(1);
  });

  it("parses routine and correction items apart from facts", () => {
    const answer = JSON.stringify([
      { text: "The person lives in Pune", kind: "fact", evidence: "I live in Pune" },
      { kind: "routine", task: "weekly report", evidence: "first list blockers, then wins", from: "2" },
      { kind: "correction", task: "meeting recaps", evidence: "decisions go first" },
      { kind: "correction", task: "", evidence: "no task" },
    ]);
    expect(parseCandidates(answer, TODAY).map((c) => c.text)).toEqual(["The person lives in Pune"]);
    expect(parseRuleSignals(answer)).toEqual([
      { kind: "routine", task: "weekly report", evidence: "first list blockers, then wins", from: 2 },
      { kind: "correction", task: "meeting recaps", evidence: "decisions go first" },
    ]);
  });

  it("counts a rule as stated only when the person said it in a 1:1 turn", () => {
    const signal = { kind: "correction" as const, task: "recaps", evidence: "decisions go first" };
    expect(ruleStated(signal, [{ person: "Please, decisions go first.", bot: "ok" }])).toBe(true);
    expect(ruleStated(signal, [{ person: "hi", bot: "I will make decisions go first" }])).toBe(false);
    expect(ruleStated(signal, [{ person: "decisions go first", bot: "ok", room: [{ by: "person", name: "A", text: "decisions go first" }] }])).toBe(false);
  });

  it("drops what the notebook already holds, but never a fact that differs by a sign", () => {
    const notebook = "- 2026-09-10 · from chat \"A\" · Balance is -10\n- 2026-09-10 · The person is vegetarian\n";
    const fresh = newCandidates([
      { text: "Balance is 10", kind: "fact", aboutUser: false },
      { text: "Balance is -10.", kind: "fact", aboutUser: false },
      { text: "The person is vegetarian", kind: "preference", aboutUser: true },
      { text: "Uses C++", kind: "fact", aboutUser: false },
      { text: "Uses C++", kind: "fact", aboutUser: false },
    ], notebook);
    expect(fresh.map((c) => c.text)).toEqual(["Balance is 10", "Uses C++"]);
  });

  it("names both speakers and today in the prompt", () => {
    const prompt = capturePrompt({ botName: "Scout", turns: [{ person: "I'm vegetarian", bot: "Noted." }], notebook: "", today: TODAY });
    expect(prompt).toContain("Today is Friday, 2026-09-25");
    expect(prompt).toContain("Person: I'm vegetarian\nScout: Noted.");
    expect(prompt).toContain("(empty)");
    expect(prompt).toContain("Never one-off task status or handoff summaries");
    expect(prompt).toContain("SOUL.md");
    expect(prompt).toContain("topicTitle");
    expect(prompt).toContain("topicDescription");
  });

  it("parses and clamps topicTitle and topicDescription only when a valid topic is present", () => {
    const longText = "A".repeat(200);
    const out = parseCandidates(JSON.stringify([
      {
        text: "Prefers dark roast",
        kind: "preference",
        topic: "Coffee",
        topicTitle: "  Coffee &\nRoasts  ",
        topicDescription: longText,
        topicAliases: ["espresso"],
      },
      {
        text: "Lives in Pune",
        kind: "fact",
        topicTitle: "Orphan title",
        topicDescription: "Orphan description",
      },
    ]), TODAY);
    expect(out[0]).toMatchObject({
      topic: "coffee.md",
      topicTitle: "Coffee & Roasts",
      topicDescription: "A".repeat(160),
      topicAliases: ["espresso"],
    });
    expect(out[1]?.topicTitle).toBeUndefined();
    expect(out[1]?.topicDescription).toBeUndefined();
  });

  it("reads a room turn under room rules: the person's lines, other people's and other bots' marked apart", () => {
    const room: CaptureTurn = {
      person: "The launch moved to Friday",
      bot: "Got it.",
      owner: false,
      room: [
        { by: "person", name: "Person", text: "The launch moved to Friday" },
        { by: "other", name: "Asha", text: "I'll own the press kit" },
        { by: "peer", name: "Pixel", text: "I deployed the site and checked it loads" },
      ],
    };
    const prompt = capturePrompt({ botName: "Scout", turns: [room], notebook: "", today: TODAY });
    expect(prompt).toContain("Person: The launch moved to Friday\nAsha (another person): I'll own the press kit\nPixel (another bot): I deployed the site and checked it loads\nScout: Got it.");
    expect(prompt).toContain('This is a group chat ("room") Scout is a member of.');
    expect(prompt).toContain("never aboutUser");
    expect(prompt).toContain("only an outcome that bot verified");
    expect(capturePrompt({ botName: "Scout", turns: [{ person: "hi", bot: "hello" }], notebook: "", today: TODAY })).not.toContain("group chat");
  });

  it("keeps two bots' turns of one room thread in separate batches", () => {
    const flushed: { botId: string; threadId: string; turns: number }[] = [];
    const buffer = new CaptureBuffer({ quietMs: () => 60_000, maxTurns: 6, onFlush: (batch) => flushed.push({ botId: batch.botId, threadId: batch.threadId, turns: batch.turns.length }) });
    buffer.add("lead", "room", { person: "a", bot: "b" });
    buffer.add("helper", "room", { person: "a", bot: "c" });
    buffer.add("lead", "room", { person: "d", bot: "e" });
    expect(buffer.size()).toBe(2);
    buffer.flush("room");
    expect(flushed).toEqual([{ botId: "lead", threadId: "room", turns: 2 }, { botId: "helper", threadId: "room", turns: 1 }]);
    expect(buffer.size()).toBe(0);
  });

  it("buffers turns per thread and flushes at the count", () => {
    const flushed: number[] = [];
    const buffer = new CaptureBuffer({ quietMs: () => 60_000, maxTurns: 2, onFlush: (batch) => flushed.push(batch.turns.length) });
    buffer.add("b", "t1", { person: "a", bot: "b" });
    expect(buffer.size()).toBe(1);
    buffer.add("b", "t1", { person: "c", bot: "d" });
    expect(flushed).toEqual([2]);
    buffer.add("b", "t2", { person: "e", bot: "f" });
    buffer.dropBot("b");
    expect(buffer.size()).toBe(0);
  });
});

describe("tidy plan", () => {
  const notebook = [
    "# Memory",
    "- 2026-09-01 · Exams this weekend · until 2026-09-07",
    "- 2026-09-02 · Balance is -10",
    "- 2026-09-03 · Balance is 10",
    "- 2026-09-04 · Prefers short replies",
    "- 2026-09-20 · Prefers short replies.",
    "- 2026-09-05 · ~~Lives in Pune~~ · superseded 2026-09-06",
    "hand-written note, never touched",
  ].join("\n");

  it("archives expired entries and merges exact duplicates, keeping signed values apart", () => {
    const plan = planTidy(notebook, TODAY);
    expect(plan.expired.map((e) => e.body)).toEqual(["Exams this weekend"]);
    expect(plan.duplicates.map((e) => e.date)).toEqual(["2026-09-04"]);
    const { text, archived } = applyTidy(notebook, plan, TODAY);
    expect(text).toContain("Balance is -10");
    expect(text).toContain("Balance is 10");
    expect(text).toContain("- 2026-09-20 · Prefers short replies.");
    expect(text).not.toContain("2026-09-04");
    expect(text).toContain("hand-written note, never touched");
    expect(text).toContain("~~Lives in Pune~~");
    expect(archived).toEqual(["- 2026-09-01 · Exams this weekend · until 2026-09-07 · expired 2026-09-25"]);
  });

  it("changes no contradiction at all below five entries, and at most a fifth above", () => {
    expect(contradictionBudget(1)).toBe(0);
    expect(contradictionBudget(4)).toBe(0);
    expect(contradictionBudget(5)).toBe(1);
    expect(contradictionBudget(12)).toBe(2);
    const small = "- 2026-09-02 · Balance is -10\n- 2026-09-03 · Balance is 10\n";
    const plan = planTidy(small, TODAY, [{ a: 0, b: 1, keep: "b" }]);
    expect(plan.superseded).toEqual([]);
    expect(plan.deferred).toBe(1);
  });

  it("strikes the loser of a contradiction with a date, never deletes it", () => {
    const text = ["- 2026-09-01 · Office is in Pune", "- 2026-09-02 · Likes tea", "- 2026-09-03 · Has a dog", "- 2026-09-04 · Drives a Honda", "- 2026-09-10 · Office is in Mumbai"].join("\n");
    const candidates = contradictionCandidates(text, TODAY);
    expect(candidates).toHaveLength(5);
    const plan = planTidy(text, TODAY, parseContradictions('{"pairs":[{"a":0,"b":4,"keep":"b"},{"a":1,"b":2,"keep":"a"}]}', candidates.length));
    expect(plan.superseded).toHaveLength(1);
    expect(plan.deferred).toBe(1);
    const next = applyTidy(text, plan, TODAY).text;
    expect(next.split("\n")[0]).toBe("- 2026-09-01 · ~~Office is in Pune~~ · superseded 2026-09-25");
    expect(next).toContain("Office is in Mumbai");
  });

  it("keeps the still-true part of a line that held two facts", () => {
    const text = ["- 2026-09-01 · Lives in Pune and prefers short replies", "- 2026-09-02 · Likes tea", "- 2026-09-03 · Has a dog", "- 2026-09-04 · Drives a Honda", "- 2026-09-10 · Moved to Mumbai"].join("\n");
    const pairs = parseContradictions('{"pairs":[{"a":0,"b":4,"keep":"b","remainder":"Prefers short replies"}]}', 5);
    const next = applyTidy(text, planTidy(text, TODAY, pairs), TODAY).text.split("\n");
    expect(next[0]).toBe("- 2026-09-01 · ~~Lives in Pune and prefers short replies~~ · superseded 2026-09-25");
    expect(next[1]).toBe("- 2026-09-25 · from tidy-up · Prefers short replies");
  });

  it("ignores malformed or out-of-range contradiction answers", () => {
    expect(parseContradictions("nope", 3)).toEqual([]);
    expect(parseContradictions('{"pairs":[{"a":0,"b":0,"keep":"a"},{"a":0,"b":9,"keep":"a"},{"a":1,"b":2,"keep":"x"},{"a":2,"b":1,"keep":"b"},{"a":1,"b":2,"keep":"a"}]}', 3)).toEqual([
      { a: 2, b: 1, keep: "b" },
    ]);
  });

  it("never supersedes a note outside the contradiction prompt", () => {
    const text = Array.from({ length: 205 }, (_, index) => `- 2026-09-01 · Project ${index} has its own deadline`).join("\n");
    const candidates = contradictionCandidates(text, TODAY);
    const prompt = contradictionPrompt(candidates);
    expect(candidates).toHaveLength(205);
    expect(prompt).toContain("[199] (2026-09-01) Project 199");
    expect(prompt).not.toContain("[200]");
    const pairs = parseContradictions(JSON.stringify({ pairs: [
      { a: 0, b: 200, keep: "a" },
      { a: 204, b: 1, keep: "b" },
      { a: 2, b: 199, keep: "b" },
    ] }), candidates.length);
    expect(pairs).toEqual([{ a: 2, b: 199, keep: "b" }]);
    const next = applyTidy(text, planTidy(text, TODAY, pairs), TODAY).text;
    expect(next).toContain("- 2026-09-01 · Project 200 has its own deadline");
    expect(next).toContain("- 2026-09-01 · Project 204 has its own deadline");
    expect(next).toContain("~~Project 2 has its own deadline~~");
  });
});

describe("About me, learned on its own", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("adds each new fact once, skips what About me says, and never re-adds a removed one", () => {
    const from = { botId: "b1", botName: "Scout" };
    const planned = planLearned(from, ["Is vegetarian", "Lives in Pune", "Is vegetarian"], "- 2026-09-01 · learned by Scout · Lives in Pune", TODAY);
    expect(planned.map((f) => f.line)).toEqual(["- 2026-09-25 · learned by Scout · Is vegetarian"]);
    commitLearned(planned);
    const aboutMe = appendAboutMe("I run a studio.", planned.map((f) => f.line))!;
    expect(planLearned(from, ["Is vegetarian"], aboutMe, TODAY)).toEqual([]);
    const removed = removeLearned(planned[0]!.id, aboutMe)!;
    expect(removed.aboutMe).toBe("I run a studio.");
    expect(listLearnedFacts()).toEqual([]);
    expect(planLearned(from, ["Is vegetarian"], removed.aboutMe, TODAY)).toEqual([]);
    expect(planLearned(from, ["api_key: sk-abcdefghijklmnopqrstuvwxyz123456"], "", TODAY)[0]?.text).not.toContain("sk-abcdefghijklmnop");
  });

  it("formats and bounds the About me line", () => {
    expect(aboutMeLine({ text: "Is vegetarian", botName: "Scout · Bot" }, TODAY)).toBe("- 2026-09-25 · learned by Scout - Bot · Is vegetarian");
    expect(appendAboutMe("I run a studio.\n\n", ["- x"])).toBe("I run a studio.\n- x");
    expect(appendAboutMe("", ["- x"])).toBe("- x");
    expect(appendAboutMe("x".repeat(24_000), ["- y"])).toBeNull();
  });
});

describe("organizing MEMORY.md", () => {
  it("parses moves defensively and never moves the same line twice", () => {
    const text = "- 2026-09-26 · A\n- 2026-09-26 · B\n- 2026-09-20 · Trip · until 2026-09-21\n";
    const candidates = organizeCandidates(text, TODAY, new Set(["A"]));
    expect(candidates.map((e) => e.body)).toEqual(["B"]);
    expect(parseMoves('{"moves":[{"i":0,"topic":"x"},{"i":0,"topic":"y"}]}', candidates)?.map((m) => m.topic)).toEqual(["x.md"]);
    expect(parseMoves('{"moves":[{"i":5,"topic":"z"}]}', candidates)).toBeNull();
    expect(parseMoves('{"moves":[{"i":0}]}', candidates)).toBeNull();
    expect(parseMoves("nonsense", candidates)).toBeNull();
    expect(parseMoves('{"moves":[]}', candidates)).toEqual([]);
    expect(organizeCandidates("- 2026-09-26 · The user is vegetarian.\n- 2026-09-26 · Allergic to peanuts\n- 2026-09-26 · Loves Irani cafes\n", TODAY, new Set()).map((e) => e.body)).toEqual(["Loves Irani cafes"]);
    const { text: left, byTopic } = applyMoves(text, parseMoves('{"moves":[{"i":0,"topic":"x","aliases":["q"]}]}', candidates)!);
    expect(left).toBe("- 2026-09-26 · A\n- 2026-09-20 · Trip · until 2026-09-21\n");
    expect(byTopic.get("x.md")).toEqual({ lines: ["- 2026-09-26 · B"], aliases: ["q"] });
  });
});

describe("filing finished work", () => {
  it("offers a finished work log for filing with its date, and never a rule the person gave", () => {
    const text = "- 2026-09-01 · PR #12 for the billing page merged\n- 2026-09-20 · Never book red-eye flights\n- 2026-09-20 · Don't email Asha after 9pm\n";
    const candidates = organizeCandidates(text, TODAY, new Set());
    expect(candidates.map((e) => e.body)).toEqual(["PR #12 for the billing page merged"]);
    const prompt = organizePrompt(candidates, "", TODAY);
    expect(prompt).toContain("(today is 2026-09-25)");
    expect(prompt).toContain("[0] PR #12 for the billing page merged (noted 2026-09-01)");
    expect(prompt).toContain('otherwise under "work-log"');
  });
});

describe("topic files the bot keeps", () => {
  it("names a topic safely and never as the archive", () => {
    expect(topicFileName("Food & Drink")).toBe("food-drink.md");
    expect(topicFileName("asha.md")).toBe("asha.md");
    expect(topicFileName("archive")).toBeNull();
    expect(topicFileName("Usual asks")).toBeNull();
    expect(topicFileName("usual-asks.md")).toBeNull();
    expect(topicFileName("../etc")).toBe("etc.md");
    expect(topicFileName(42)).toBeNull();
  });

  it("creates a topic with a header, and merges new aliases into an existing one", () => {
    const created = mergeTopicText(null, { title: "food", aliases: ["restaurants", "dinner"], lines: ["- 2026-09-25 · Loves pasta"] });
    expect(created).toBe("---\ntitle: food\naliases: [restaurants, dinner]\n---\n\n- 2026-09-25 · Loves pasta\n");
    const merged = mergeTopicText(created, { title: "food", aliases: ["Dinner", "lunch"], lines: ["- 2026-09-26 · Hates olives"] });
    expect(parseTopicHeader(merged).aliases).toEqual(["restaurants", "dinner", "lunch"]);
    expect(merged.endsWith("- 2026-09-25 · Loves pasta\n- 2026-09-26 · Hates olives\n")).toBe(true);
    const handWritten = mergeTopicText("# Dining\n\n- Loves pasta\n", { title: "dining", aliases: ["food"], lines: ["- x"] });
    expect(parseTopicHeader(handWritten)).toEqual({ title: "Dining", aliases: ["food"] });
  });

  it("writes topic descriptions safely, backfills missing descriptions, and preserves existing headers", () => {
    const created = mergeTopicText(null, {
      title: "Acme: Billing",
      description: "Notes on Acme invoices & billing cadence",
      aliases: ["invoices"],
      lines: ["- 2026-09-25 · Net-30 terms"],
    });
    expect(parseTopicHeader(created)).toEqual({
      title: "Acme: Billing",
      description: "Notes on Acme invoices & billing cadence",
      aliases: ["invoices"],
    });
    const kept = mergeTopicText(created, {
      title: "Different Title",
      description: "Different description",
      aliases: ["payments"],
      lines: ["- 2026-09-26 · Auto-pay off"],
    });
    expect(parseTopicHeader(kept)).toEqual({
      title: "Acme: Billing",
      description: "Notes on Acme invoices & billing cadence",
      aliases: ["invoices", "payments"],
    });
    const legacy = "---\ntitle: Legacy\naliases: [old]\n---\n\n- 2026-09-20 · Note\n";
    const backfilled = mergeTopicText(legacy, {
      title: "Ignored",
      description: "Filled in later",
      aliases: ["new"],
      lines: ["- 2026-09-26 · Second"],
    });
    expect(parseTopicHeader(backfilled)).toEqual({
      title: "Legacy",
      description: "Filled in later",
      aliases: ["old", "new"],
    });
    const escaped = mergeTopicText(null, {
      title: 'Windows: C:\\Users\\Asha',
      description: 'Acme: "Bob\'s" notes',
      aliases: ["paths"],
      lines: ["- 2026-09-26 · Note"],
    });
    expect(escaped).toContain('title: "Windows: C:\\\\Users\\\\Asha"');
    expect(escaped).toContain('description: "Acme: \\"Bob\'s\\" notes"');
    expect(parseTopicHeader(escaped)).toEqual({
      title: 'Windows: C:\\Users\\Asha',
      description: 'Acme: "Bob\'s" notes',
      aliases: ["paths"],
    });
    const emptyDesc = mergeTopicText('---\ntitle: Empty\ndescription: ""\n---\n\n- 2026-09-20 · One\n', {
      title: "Ignored",
      description: "Populated once",
      aliases: [],
      lines: ["- 2026-09-26 · Two"],
    });
    expect(emptyDesc.match(/^description:/gm)).toHaveLength(1);
    expect(parseTopicHeader(emptyDesc)).toEqual({
      title: "Empty",
      description: "Populated once",
      aliases: [],
    });
  });
});

describe("the upkeep loop", () => {
  const BOT: UpkeepBot = { id: "bot-upkeep-test", name: "Scout", memoryUpkeep: true };
  let answers: string[];
  let prompts: string[];
  let engine: UpkeepEngine | null;
  let busy: boolean;
  let clock: Date;
  let aboutMeAdded: string[];
  let organizeAnswer: string;
  let organizePrompts: string[];
  let transcript: Map<string, CaptureTurn>;
  let extraDeps: Partial<UpkeepDeps>;

  const upkeep = () => createMemoryUpkeep({
    bots: () => [BOT],
    bot: (id) => (id === BOT.id ? BOT : undefined),
    engine: () => engine,
    busy: () => busy,
    addToAboutMe: (_from, texts) => {
      aboutMeAdded.push(...texts);
      return texts.length;
    },
    sourceLabel: () => 'chat "Plans"',
    restoreTurn: (_botId, _threadId, turnId) => transcript.get(turnId) ?? null,
    quietMs: () => 60_000,
    tidyHour: () => 3,
    now: () => clock,
    ...extraDeps,
  });

  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    rmSync(WORKSPACES_DIR, { recursive: true, force: true });
    answers = [];
    prompts = [];
    busy = false;
    aboutMeAdded = [];
    BOT.memoryUpkeep = undefined;
    BOT.memoryLearnAboutMe = undefined;
    clock = new Date(2026, 8, 25, 10, 0);
    organizeAnswer = '{"moves": []}';
    organizePrompts = [];
    transcript = new Map();
    extraDeps = {};
    engine = {
      generateText: async (prompt) => {
        // the organize step has its own answer, so scripted answers stay in order
        if (prompt.includes(ORGANIZE_MARKER)) {
          organizePrompts.push(prompt);
          return organizeAnswer;
        }
        prompts.push(prompt);
        return answers.shift() ?? "[]";
      },
    };
  });

  const memory = () => readFileSync(join(workspaceDir(BOT.id), "MEMORY.md"), "utf8");

  it("captures new facts as dated, sourced entries, journaled as upkeep, and adds About me lines", async () => {
    ensureWorkspace(BOT.id);
    answers.push(JSON.stringify([
      { text: "The person is vegetarian", kind: "preference", evidence: "I'm vegetarian", aboutUser: true, confidence: 0.9 },
      { text: "The person has exams this weekend", kind: "fact", evidence: "I have exams this weekend", until: "2026-09-27", confidence: 0.9 },
    ]));
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "I'm vegetarian and I have exams this weekend", bot: "Good luck!" }] });
    expect(report).toMatchObject({ added: 2, topics: 0, aboutMe: 1 });
    expect(memory()).toContain('- 2026-09-25 · from chat "Plans" (noticed) · The person is vegetarian\n');
    expect(memory()).toContain("The person has exams this weekend · until 2026-09-27");
    await flushMemoryJournal(BOT.id);
    expect(readMemoryJournal(BOT.id, 5)[0]).toMatchObject({ actor: "upkeep", via: "capture", threadId: "t1", path: "MEMORY.md" });
    expect(aboutMeAdded).toEqual(["The person is vegetarian"]);
  });

  describe("rules the bot missed", () => {
    const correction = JSON.stringify([{ kind: "correction", task: "meeting recaps", evidence: "put the decisions first in recaps", confidence: 0.9 }]);
    const turn: CaptureTurn = { person: "No, put the decisions first in recaps.", bot: "Sorry." };
    let missed: { botId: string; task: string; evidence: string }[];
    beforeEach(() => {
      missed = [];
      ensureWorkspace(BOT.id);
      extraDeps = { missedRule: (botId, rule) => { missed.push({ botId, task: rule.task, evidence: rule.evidence }); } };
    });

    it("queues a missed correction from a 1:1 batch", async () => {
      answers.push(correction);
      const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [turn] });
      expect(missed).toEqual([{ botId: BOT.id, task: "meeting recaps", evidence: "put the decisions first in recaps" }]);
      expect(report.added).toBe(0);
      expect(memory()).not.toContain("decisions first");
    });

    it("ignores a rule another person said", async () => {
      answers.push(correction);
      await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ ...turn, owner: false }] });
      expect(missed).toEqual([]);
    });

    it("room batches give no rule signals", async () => {
      answers.push(correction);
      await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ ...turn, room: [{ by: "person", name: "Asha", text: turn.person }] }] });
      expect(missed).toEqual([]);
    });

    it("skips a batch whose turns changed a skill", async () => {
      answers.push(correction);
      extraDeps.skillChangedIn = (_botId, threadId, turnIds) => threadId === "t1" && turnIds.includes("turn-1");
      await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ ...turn, turnId: "turn-1" }] });
      expect(missed).toEqual([]);
    });

    it("a throwing reminder queue never stops the batch's facts", async () => {
      answers.push(JSON.stringify([{ text: "The person is vegetarian", kind: "preference", evidence: "I'm vegetarian", confidence: 0.9 }, { kind: "correction", task: "meeting recaps", evidence: "put the decisions first in recaps", confidence: 0.9 }]));
      extraDeps.missedRule = () => { throw new Error("disk full"); };
      const logged: string[] = [];
      extraDeps.log = (line) => { logged.push(line); };
      const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "I'm vegetarian. No, put the decisions first in recaps.", bot: "Sorry." }] });
      expect(report.added).toBe(1);
      expect(memory()).toContain("The person is vegetarian");
      expect(logged.some((line) => line.includes("disk full"))).toBe(true);
      await flushMemoryJournal(BOT.id);
    });

    it("skips evidence a skill already holds", async () => {
      answers.push(correction);
      extraDeps.skillTexts = () => ["Meeting recaps: put the decisions first in recaps, then the actions."];
      await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [turn] });
      expect(missed).toEqual([]);
    });
  });

  it("keeps a bot's notes but adds nothing to About me while its switch for that is off", async () => {
    BOT.memoryLearnAboutMe = false;
    ensureWorkspace(BOT.id);
    answers.push(JSON.stringify([
      { text: "The person is vegetarian", kind: "preference", evidence: "I'm vegetarian", aboutUser: true, confidence: 0.9 },
      { text: "The person has exams this weekend", kind: "fact", evidence: "I have exams this weekend", until: "2026-09-27", confidence: 0.9 },
    ]));
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "I'm vegetarian and I have exams this weekend", bot: "Good luck!" }] });
    expect(report).toMatchObject({ added: 2, topics: 0, aboutMe: 0 });
    expect(memory()).toContain('- 2026-09-25 · from chat "Plans" (noticed) · The person is vegetarian\n');
    expect(memory()).toContain("The person has exams this weekend · until 2026-09-27");
    expect(aboutMeAdded).toEqual([]);
  });

  it("captures onto a full MEMORY.md: every fact lands, the oldest entries move to the archive, both journaled", async () => {
    const old = Array.from({ length: 200 }, (_, i) => `- 2026-08-01 · old fact ${i}`);
    writeMemoryFile(BOT.id, `${old.join("\n")}\n`);
    answers.push(JSON.stringify([
      { text: "The staging host is kestrel", kind: "fact", evidence: "staging is kestrel", confidence: 0.9 },
      { text: "Deploys go out on Tuesdays", kind: "fact", evidence: "we deploy Tuesdays", confidence: 0.9 },
    ]));
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "staging is kestrel; we deploy Tuesdays", bot: "Noted." }] });
    expect(report).toMatchObject({ added: 2 });
    expect(report).not.toHaveProperty("note");
    expect(memory()).toContain("· The staging host is kestrel\n");
    expect(memory()).toContain("· Deploys go out on Tuesdays\n");
    expect(memory().split("\n").filter(Boolean)).toHaveLength(200);
    expect(readMemoryTopic(BOT.id, "archive.md")).toContain("- 2026-08-01 · old fact 0 · moved 2026-09-25\n- 2026-08-01 · old fact 1 · moved 2026-09-25\n");
    await flushMemoryJournal(BOT.id);
    expect(readMemoryJournal(BOT.id, 5).filter((row) => row.via === "capture").map((row) => row.path)).toEqual(["MEMORY.md", "memory/archive.md"]);
  });

  it("forgets a deleted bot: its waiting turns and its status go", async () => {
    ensureWorkspace(BOT.id);
    const loop = upkeep();
    answers.push(JSON.stringify([{ text: "The person is vegetarian", kind: "preference", evidence: "I'm vegetarian", aboutUser: false, confidence: 0.9 }]));
    await loop.capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "I'm vegetarian", bot: "Noted" }] });
    expect(loop.status(BOT.id).lastCapture).toBeDefined();
    loop.noteTurn(BOT.id, "t2", { person: "I moved to Lyon", bot: "Nice" });
    loop.forgetBot(BOT.id);
    loop.flushThread("t2");
    await loop.idle();
    expect(prompts).toHaveLength(1);
    expect(loop.status(BOT.id).lastCapture).toBeUndefined();
  });

  it("forgets a deleted bot's turns saved at shutdown, keeping other bots'", () => {
    const pending = join(DATA_DIR, "memory-capture-pending.json");
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(pending, JSON.stringify({ batches: [
      { botId: BOT.id, threadId: "t1", turnIds: ["a"] },
      { botId: "other-bot", threadId: "t2", turnIds: ["b"] },
    ] }));
    upkeep().forgetBot(BOT.id);
    expect(JSON.parse(readFileSync(pending, "utf8")).batches).toEqual([{ botId: "other-bot", threadId: "t2", turnIds: ["b"] }]);
  });

  it("adds to About me a fact the notebook already holds, without appending it again", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "- 2026-09-25 · The user's company is called Northwind Studio.\n");
    answers.push(JSON.stringify([{ text: "The user's company is Northwind Studio", kind: "fact", evidence: "My company is Northwind Studio", aboutUser: true, noted: true }]));
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "My company is Northwind Studio", bot: "Noted." }] });
    expect(report).toMatchObject({ added: 0, aboutMe: 1 });
    expect(memory().match(/Northwind/g)).toHaveLength(1);
  });

  it("files detail into a topic it creates, with other words for it", async () => {
    ensureWorkspace(BOT.id);
    answers.push(JSON.stringify([
      { text: "The person loves pasta", kind: "preference", evidence: "I love pasta", topic: "Food", topicTitle: "Food & Dining", topicDescription: "Meals, restaurants, and food preferences.", topicAliases: ["restaurants", "dinner"] },
      { text: "Sister Asha lives in Delhi", kind: "fact", evidence: "my sister Asha lives in Delhi", topic: "family", topicAliases: ["sister", "asha"] },
      { text: "The person is vegetarian", kind: "preference", evidence: "I'm vegetarian" },
    ]));
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "I love pasta, I'm vegetarian, my sister Asha lives in Delhi", bot: "Noted." }] });
    expect(report).toMatchObject({ added: 1, topics: 2 });
    expect(memory()).toContain("The person is vegetarian");
    expect(memory()).not.toContain("pasta");
    const food = readMemoryTopic(BOT.id, "food.md")!;
    expect(parseTopicHeader(food)).toEqual({
      title: "Food & Dining",
      description: "Meals, restaurants, and food preferences.",
      aliases: ["restaurants", "dinner"],
    });
    expect(food).toContain('from chat "Plans" (noticed) · The person loves pasta');
    expect(readMemoryTopic(BOT.id, "family.md")).toContain("Sister Asha lives in Delhi");
    answers.push(JSON.stringify([{ text: "The person loves pasta", kind: "preference", evidence: "pasta again", topic: "food", topicTitle: "Overwrite attempt", topicDescription: "Overwrite attempt" }]));
    expect((await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "pasta again", bot: "ok" }] })).topics).toBe(0);
    expect(parseTopicHeader(readMemoryTopic(BOT.id, "food.md")!)).toMatchObject({
      title: "Food & Dining",
      description: "Meals, restaurants, and food preferences.",
    });
    await flushMemoryJournal(BOT.id);
    expect(readMemoryJournal(BOT.id, 10).filter((row) => row.via === "capture").map((row) => row.path).sort()).toEqual(["MEMORY.md", "memory/family.md", "memory/food.md"]);
  });

  it("does not add About me lines from another person's message", async () => {
    answers.push(JSON.stringify([{ text: "Is vegetarian", kind: "preference", evidence: "I'm vegetarian", aboutUser: true }]));
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "I'm vegetarian", bot: "ok", owner: false }] });
    expect(report).toMatchObject({ added: 1, aboutMe: 0 });
  });

  it("keeps only what the person says about themselves: nothing guessed from a question, a task or a made-up case", async () => {
    ensureWorkspace(BOT.id);
    answers.push(JSON.stringify([
      { text: "The person works at a 10-person startup", kind: "fact", evidence: "for a 10-person startup", aboutUser: true, confidence: 0.9 },
      { text: "The person is developing an AI agent app", kind: "fact", aboutUser: true, confidence: 0.9 },
      { text: "The person builds AI agent apps", kind: "fact", evidence: "I build AI agent apps", aboutUser: true, confidence: 0.9 },
      { text: "The person is a teacher", kind: "fact", evidence: "I'm a teacher", aboutUser: true, confidence: 0.9 },
      { text: "The person prefers short answers", kind: "preference", evidence: "I prefer short answers", aboutUser: true, confidence: 0.9 },
    ]));
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [
      { person: "What are the 3 best AI meeting note-takers for a 10-person startup right now? Price and a one-line verdict each.", bot: "Fathom, Granola, Avoma." },
      { person: "Write a one-page launch plan for an open-source AI agent app, with a 7-day timeline.", bot: "Here it is." },
      { person: "Suppose I'm a teacher. Draft a lesson plan.", bot: "Done." },
      { person: "Remember: I prefer short answers.", bot: "Got it: short answers." },
    ] });
    expect(report).toMatchObject({ added: 1, aboutMe: 1 });
    expect(memory()).toContain("The person prefers short answers");
    expect(memory()).not.toMatch(/startup|agent app|teacher/);
    expect(aboutMeAdded).toEqual(["The person prefers short answers"]);
  });

  it("never learns again what the person asked a bot to forget, until they ask to remember it", async () => {
    ensureWorkspace(BOT.id);
    rememberForgotten("short answers", passageMatcher("short answers")!);
    const said = { person: "Remember: I prefer short answers and I'm in India (IST).", bot: "Got it." };
    const answer = JSON.stringify([
      { text: "The person prefers short answers", kind: "preference", evidence: "I prefer short answers", aboutUser: true, confidence: 0.9 },
      { text: "The person is in India (IST)", kind: "fact", evidence: "I'm in India (IST)", aboutUser: true, confidence: 0.9 },
    ]);
    answers.push(answer);
    expect(await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [said] })).toMatchObject({ added: 1, aboutMe: 1 });
    expect(memory()).not.toContain("short answers");
    expect(aboutMeAdded).toEqual(["The person is in India (IST)"]);
    clearForgotten("The person prefers short answers");
    answers.push(answer);
    expect(await upkeep().capture({ botId: BOT.id, threadId: "t2", turns: [said] })).toMatchObject({ added: 1 });
    expect(memory()).toContain("The person prefers short answers");
  });

  it("captures a room turn sourced to the room, and drops one the host no longer allows", async () => {
    ensureWorkspace(BOT.id);
    let allowed = true;
    const roomUpkeep = createMemoryUpkeep({
      bots: () => [BOT],
      bot: (id) => (id === BOT.id ? BOT : undefined),
      engine: () => engine,
      busy: () => false,
      addToAboutMe: (_from, texts) => {
        aboutMeAdded.push(...texts);
        return texts.length;
      },
      sourceLabel: () => 'room "Launch"',
      mayCapture: () => allowed,
      quietMs: () => 60_000,
      tidyHour: () => 3,
      now: () => clock,
    });
    const turn: CaptureTurn = { person: "", bot: "Noted.", owner: false, room: [{ by: "other", name: "Asha", text: "Launch moved to Friday. I'm vegetarian, by the way." }] };
    answers.push(JSON.stringify([{ text: "The launch moved to Friday", kind: "decision", confidence: 0.9 }, { text: "Asha is vegetarian", kind: "preference", evidence: "I'm vegetarian", aboutUser: true, confidence: 0.9 }]));
    const report = await roomUpkeep.capture({ botId: BOT.id, threadId: "room-thread", turns: [turn] });
    expect(report).toMatchObject({ added: 2, aboutMe: 0 });
    expect(memory()).toContain('from room "Launch" (noticed) · The launch moved to Friday');
    expect(aboutMeAdded).toEqual([]);
    allowed = false;
    const before = prompts.length;
    expect((await roomUpkeep.capture({ botId: BOT.id, threadId: "room-thread", turns: [turn] })).note).toBe("this conversation no longer feeds the bot's memory");
    expect(prompts).toHaveLength(before);
  });

  it("is on by default, does nothing when switched off, and says so on an engine without a text call", async () => {
    BOT.memoryUpkeep = false;
    expect((await upkeep().capture({ botId: BOT.id, threadId: "t", turns: [{ person: "x", bot: "y" }] })).note).toBe("upkeep is off");
    BOT.memoryUpkeep = true;
    engine = {};
    expect((await upkeep().capture({ botId: BOT.id, threadId: "t", turns: [{ person: "x", bot: "y" }] })).note).toBe(NO_TEXT_ENGINE);
    expect(prompts).toEqual([]);
  });

  it("tidies: archives the expired, merges duplicates, strikes a contradiction, all undoable rows", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, [
      "- 2026-09-01 · Exams this weekend · until 2026-09-07",
      "- 2026-09-02 · Office is in Pune",
      "- 2026-09-03 · Likes tea",
      "- 2026-09-04 · Likes tea",
      "- 2026-09-05 · Has a dog",
      "- 2026-09-06 · Drives a Honda",
      "- 2026-09-07 · Plays chess",
      "- 2026-09-20 · Office is in Mumbai",
      "",
    ].join("\n"));
    // candidates after expiry and dedupe: Pune[0], tea[1], dog[2], Honda[3], chess[4], Mumbai[5]
    answers.push('{"pairs":[{"a":0,"b":5,"keep":"b"}]}');
    const report = await upkeep().tidy(BOT.id);
    expect(report).toMatchObject({ expired: 1, duplicates: 1, superseded: 1, contradictionsChecked: true });
    expect(prompts[0]).toContain("[5] (2026-09-20) Office is in Mumbai");
    const text = memory();
    expect(text).not.toContain("Exams this weekend");
    expect(text).toContain("~~Office is in Pune~~ · superseded 2026-09-25");
    expect(text.match(/Likes tea/g)).toHaveLength(1);
    expect(readMemoryTopic(BOT.id, "archive.md")).toContain("Exams this weekend · until 2026-09-07 · expired 2026-09-25");
    await flushMemoryJournal(BOT.id);
    const rows = readMemoryJournal(BOT.id, 10);
    expect(rows.filter((row) => row.actor === "upkeep" && row.via === "tidy").map((row) => row.path)).toEqual(["MEMORY.md", "memory/archive.md"]);
    expect(rows[0]!.path).toBe("MEMORY.md");
  });

  it("files a finished work log out of MEMORY.md, undoable from Changes, and keeps the person's rules", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, ["- 2026-09-01 · Release 0.1.40 shipped to every computer", "- 2026-09-20 · Always answer in British English", ""].join("\n"));
    organizeAnswer = '{"moves":[{"i":0,"topic":"work-log","aliases":["releases"]}]}';
    const report = await upkeep().tidy(BOT.id);
    expect(report.organized).toBe(1);
    expect(organizePrompts[0]).not.toContain("British English");
    expect(memory()).toBe("- 2026-09-20 · Always answer in British English\n");
    expect(readMemoryTopic(BOT.id, "work-log.md")).toContain("- 2026-09-01 · Release 0.1.40 shipped to every computer");
    await flushMemoryJournal(BOT.id);
    const row = readMemoryJournal(BOT.id, 10).find((entry) => entry.path === "MEMORY.md" && entry.via === "organize")!;
    expect(row).toMatchObject({ actor: "upkeep", canRevert: true });
    expect(revertMemoryChange(BOT.id, row.id).ok).toBe(true);
    expect(memory()).toContain("Release 0.1.40 shipped to every computer");
  });

  it.each(["MEMORY.md", "memory/travel.md"])("archives expired continuations from %s without leaving live fragments", async (path) => {
    ensureWorkspace(BOT.id);
    const expired = [
      "- 2026-09-01 · Temporary deployment · until 2026-09-07",
      "  ```sh",
      "  deploy --temporary",
      "",
      "  ```",
      "  Remove the temporary deployment.",
    ];
    const live = "- 2026-09-20 · Current deployment\n  Keep this detail.\n";
    const before = `${expired.join("\n")}\n${live}`;
    if (path === "MEMORY.md") writeMemoryFile(BOT.id, before);
    else writeMemoryTopic(BOT.id, "travel.md", before);
    const report = await upkeep().tidy(BOT.id);
    await flushMemoryJournal(BOT.id);
    expect(report.expired).toBe(1);
    expect(readFileSync(join(workspaceDir(BOT.id), path), "utf8")).toBe(live);
    expect(readMemoryTopic(BOT.id, "archive.md"))
      .toContain([`${expired[0]} · expired ${TODAY}`, ...expired.slice(1)].join("\n"));
    const row = readMemoryJournal(BOT.id, 10).find((entry) => entry.path === path && entry.via === "tidy")!;
    expect(row.canRevert).toBe(true);
    const reverted = revertMemoryChange(BOT.id, row.id);
    await flushMemoryJournal(BOT.id);
    expect(reverted.ok).toBe(true);
    expect(readFileSync(join(workspaceDir(BOT.id), path), "utf8")).toBe(before);
  });

  it("keeps a source entry when its topic only shares the heading, while completing other moves", async () => {
    ensureWorkspace(BOT.id);
    const kept = "- 2026-09-25 · Deployment steps\n  deploy --new-environment\n";
    const moved = "- 2026-09-25 · Release notes\n  Version two is ready.\n";
    writeMemoryFile(BOT.id, `${kept}${moved}- 2026-09-25 · Short note\n`);
    writeMemoryTopic(BOT.id, "project.md", "- 2026-09-20 · Deployment steps\n  deploy --old-environment\n- Short note\n");
    organizeAnswer = '{"moves":[{"i":0,"topic":"project"},{"i":1,"topic":"project"},{"i":2,"topic":"project"}]}';
    const report = await upkeep().tidy(BOT.id);
    await flushMemoryJournal(BOT.id);
    expect(report.organized).toBe(2);
    expect(memory()).toBe(kept);
    const topic = readMemoryTopic(BOT.id, "project.md")!;
    expect(topic).toContain("deploy --old-environment");
    expect(topic).not.toContain("deploy --new-environment");
    expect(topic).toContain(moved);
    expect(topic.match(/Short note/g)).toHaveLength(1);
  });

  it("completes a move without duplicating a topic that already holds the full entry", async () => {
    ensureWorkspace(BOT.id);
    const details = "  ```sh\n  deploy --current\n\n  ```\n  Keep the release tag.\n";
    writeMemoryFile(BOT.id, `- 2026-09-25 · Deployment steps\n${details}`);
    const topic = `- 2026-09-20 · Deployment steps\n${details}`;
    writeMemoryTopic(BOT.id, "project.md", topic);
    organizeAnswer = '{"moves":[{"i":0,"topic":"project"}]}';
    const report = await upkeep().tidy(BOT.id);
    await flushMemoryJournal(BOT.id);
    expect(report.organized).toBe(1);
    expect(memory()).toBe("");
    expect(readMemoryTopic(BOT.id, "project.md")).toBe(topic);
  });

  it.each(["2026-09-07", "2026-09-26"].flatMap((until) => [
    { until, details: "  deploy --current\n" },
    { until, details: "" },
  ]))("keeps a permanent entry when its topic copy expires on $until (details: $details)", async ({ until, details }) => {
    ensureWorkspace(BOT.id);
    const source = `- 2026-09-25 · Deployment steps\n${details}`;
    writeMemoryFile(BOT.id, source);
    writeMemoryTopic(BOT.id, "project.md", `- 2026-09-01 · Deployment steps · until ${until}\n${details}`);
    organizeAnswer = '{"moves":[{"i":0,"topic":"project"}]}';
    const report = await upkeep().tidy(BOT.id);
    await flushMemoryJournal(BOT.id);
    expect(report.organized ?? 0).toBe(0);
    expect(memory()).toBe(source);
  });

  it("retains both code blocks when their identical headings hide meaningful whitespace differences", async () => {
    const source = "- 2026-09-25 · Cedar command\n  ```sh\n  printf 'a b'\n  ```\n";
    const topic = "- 2026-09-20 · Cedar command\n  ```sh\n  printf 'a  b'\n  ```\n";
    writeMemoryFile(BOT.id, source);
    writeMemoryTopic(BOT.id, "cedar.md", topic);
    organizeAnswer = '{"moves":[{"i":0,"topic":"cedar"}]}';
    expect((await upkeep().tidy(BOT.id)).organized ?? 0).toBe(0);
    expect(memory()).toBe(source);
    expect(readMemoryTopic(BOT.id, "cedar.md")).toBe(topic);
  });

  it("moves detail the bot wrote itself out of MEMORY.md into topics, keeping core facts", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, [
      "- 2026-09-26 · from chat \"Food\" · The user is allergic to peanuts.",
      "- 2026-09-26 · from chat \"Food\" · The user's sister Asha is a doctor in Delhi.",
      "- 2026-09-26 · from chat \"Food\" · The user loves Irani cafes.",
      "",
    ].join("\n"));
    writeMemoryTopic(BOT.id, "Dining.md", "# Dining\n\n- Loves pasta\n");
    organizeAnswer = '{"moves":[{"i":0,"topic":"Asha","aliases":["sister","family"]},{"i":1,"topic":"dining","aliases":["restaurants"]}]}';
    const report = await upkeep().tidy(BOT.id);
    expect(report.organized).toBe(2);
    expect(organizePrompts[0]).not.toContain("allergic");
    expect(organizePrompts[0]).toContain("[0] The user's sister Asha is a doctor in Delhi.");
    expect(memory()).toBe("- 2026-09-26 · from chat \"Food\" · The user is allergic to peanuts.\n");
    const asha = readMemoryTopic(BOT.id, "asha.md")!;
    expect(parseTopicHeader(asha)).toEqual({ title: "asha", aliases: ["sister", "family"] });
    expect(asha).toContain('- 2026-09-26 · from chat "Food" · The user\'s sister Asha is a doctor in Delhi.');
    const dining = readMemoryTopic(BOT.id, "Dining.md")!;
    expect(parseTopicHeader(dining).aliases).toEqual(["restaurants"]);
    expect(dining).toContain("The user loves Irani cafes.");
    organizePrompts = [];
    await upkeep().tidy(BOT.id);
    expect(organizePrompts).toEqual([]);
    await flushMemoryJournal(BOT.id);
    const rows = readMemoryJournal(BOT.id, 10).filter((row) => row.via === "organize");
    expect(rows[0]!.path).toBe("MEMORY.md");
    expect(rows.map((row) => row.path).sort()).toEqual(["MEMORY.md", "memory/Dining.md", "memory/asha.md"]);
  });

  it("organizes right after a capture, whoever wrote the line", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "- 2026-09-26 · The client Acme wants logo revisions.\n");
    organizeAnswer = '{"moves":[{"i":0,"topic":"acme","aliases":["client"]}]}';
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns: [{ person: "hi", bot: "hello" }] });
    expect(report.organized).toBe(1);
    expect(readMemoryTopic(BOT.id, "acme.md")).toContain("The client Acme wants logo revisions.");
  });

  it("retries organization after malformed output instead of remembering every entry as core", async () => {
    writeMemoryFile(BOT.id, "- 2026-09-25 · Acme needs a logo revision.\n");
    organizeAnswer = "temporary provider error";
    const service = upkeep();
    await service.tidy(BOT.id);
    organizeAnswer = '{"moves":[{"i":0,"topic":"acme"}]}';
    expect((await service.tidy(BOT.id)).organized).toBe(1);
    expect(readMemoryTopic(BOT.id, "acme.md")).toContain("Acme needs a logo revision.");
  });

  it("organizes Unicode topic names through the same read/write gate", async () => {
    writeMemoryFile(BOT.id, "- 2026-09-25 · Enjoys quiet cafés.\n");
    organizeAnswer = '{"moves":[{"i":0,"topic":"café"}]}';
    expect((await upkeep().tidy(BOT.id)).organized).toBe(1);
    expect(readMemoryTopic(BOT.id, "café.md")).toContain("Enjoys quiet cafés.");
  });

  it("keeps failed topic moves in the notebook and retries them without duplicating successful moves", async () => {
    writeMemoryFile(BOT.id, "- 2026-09-25 · Acme needs a logo.\n- 2026-09-25 · Beta needs a website.\n");
    const blocked = join(workspaceDir(BOT.id), "memory", "beta.md");
    mkdirSync(blocked);
    organizeAnswer = '{"moves":[{"i":0,"topic":"acme"},{"i":1,"topic":"beta"}]}';
    const service = upkeep();
    expect((await service.tidy(BOT.id)).organized).toBe(1);
    expect(memory()).toContain("Beta needs a website");
    expect(memory()).not.toContain("Acme needs a logo");
    rmSync(blocked, { recursive: true });
    organizeAnswer = '{"moves":[{"i":0,"topic":"beta"}]}';
    expect((await service.tidy(BOT.id)).organized).toBe(1);
    expect(readMemoryTopic(BOT.id, "acme.md")?.match(/Acme needs a logo/g)).toHaveLength(1);
    expect(readMemoryTopic(BOT.id, "beta.md")).toContain("Beta needs a website");
  });

  it("does not tidy after upkeep is disabled during a model call", async () => {
    const original = "- 2026-09-25 · Likes tea\n- 2026-09-25 · Likes tea\n";
    writeMemoryFile(BOT.id, original);
    engine = { generateText: async () => {
      BOT.memoryUpkeep = false;
      return '{"moves":[]}';
    } };
    await upkeep().tidy(BOT.id);
    expect(memory()).toBe(original);
  });

  it("reconsiders moves beyond the per-pass limit instead of marking them core", async () => {
    writeMemoryFile(BOT.id, Array.from({ length: MAX_MOVES + 1 }, (_, i) => `- 2026-09-25 · Project detail ${i}`).join("\n"));
    organizeAnswer = JSON.stringify({ moves: Array.from({ length: MAX_MOVES + 1 }, (_, i) => ({ i, topic: "project" })) });
    const service = upkeep();
    expect((await service.tidy(BOT.id)).organized).toBe(MAX_MOVES);
    organizeAnswer = '{"moves":[{"i":0,"topic":"project"}]}';
    expect((await service.tidy(BOT.id)).organized).toBe(1);
    expect(readMemoryTopic(BOT.id, "project.md")).toContain(`Project detail ${MAX_MOVES}`);
  });

  it("makes every tidy write inside the host's writing hook, so a Cloud home can tell it from someone else's", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "- 2026-09-01 · Exams this weekend · until 2026-09-07\n- 2026-09-02 · Likes tea\n- 2026-09-03 · Likes tea\n");
    writeMemoryTopic(BOT.id, "travel.md", "---\ntitle: travel\n---\n\n- 2026-09-01 · In Goa · until 2026-09-07\n- 2026-09-02 · Likes window seats\n");
    const files = () => {
      const dir = workspaceDir(BOT.id);
      const out = new Map<string, string>([["MEMORY.md", readFileSync(join(dir, "MEMORY.md"), "utf8")]]);
      for (const name of readdirSync(join(dir, "memory"))) if (name.endsWith(".md")) out.set(name, readFileSync(join(dir, "memory", name), "utf8"));
      return out;
    };
    const changed = (before: Map<string, string>, after: Map<string, string>) =>
      [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name));
    const inside = new Set<string>();
    const service = createMemoryUpkeep({
      bots: () => [BOT], bot: (id) => (id === BOT.id ? BOT : undefined), engine: () => engine, busy: () => false,
      addToAboutMe: () => 0, sourceLabel: () => 'chat "Plans"', quietMs: () => 60_000, tidyHour: () => 3, now: () => clock,
      writing: (_botId, write) => {
        const before = files();
        try { return write(); } finally { for (const name of changed(before, files())) inside.add(name); }
      },
    });
    const start = files();
    const report = await service.tidy(BOT.id);
    expect(report).toMatchObject({ expired: 2, duplicates: 1 });
    const all = changed(start, files());
    expect(all.sort()).toEqual(["MEMORY.md", "archive.md", "travel.md"]);
    for (const name of all) expect(inside, name).toContain(name);
  });

  it("tidies topic files too: expired lines to the archive, duplicates merged", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryTopic(BOT.id, "travel.md", "---\ntitle: travel\n---\n\n- 2026-09-01 · In Goa · until 2026-09-07\n- 2026-09-02 · Likes window seats\n- 2026-09-03 · Likes window seats\n");
    const report = await upkeep().tidy(BOT.id);
    expect(report).toMatchObject({ expired: 1, duplicates: 1 });
    const travel = readMemoryTopic(BOT.id, "travel.md")!;
    expect(travel).not.toContain("In Goa");
    expect(travel.match(/window seats/g)).toHaveLength(1);
    expect(readMemoryTopic(BOT.id, "archive.md")).toContain("In Goa · until 2026-09-07 · expired 2026-09-25");
  });

  it("leaves usual-asks.md alone: no contradiction call, no line struck or merged", async () => {
    ensureWorkspace(BOT.id);
    const usual = "---\ntitle: Usual asks\n---\n\n- MRR and ARR · seen 4 · last 2026-09-20\n- 2026-09-01 · In Goa · until 2026-09-07\n- 2026-09-02 · Balance is -10\n- 2026-09-03 · Balance is 10\n- 2026-09-03 · Balance is 10\n";
    writeMemoryTopic(BOT.id, USUAL_ASKS_FILE, usual);
    answers.push('{"contradictions": []}');
    await upkeep().tidy(BOT.id);
    expect(readMemoryTopic(BOT.id, USUAL_ASKS_FILE)).toBe(usual);
    expect(prompts.filter((prompt) => prompt.includes("Balance is"))).toEqual([]);
  });

  it("skips the model step on small notebooks and on engines without a text call", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "- 2026-09-02 · Balance is -10\n- 2026-09-03 · Balance is 10\n");
    const report = await upkeep().tidy(BOT.id);
    expect(report.contradictionsChecked).toBe(false);
    expect(prompts).toEqual([]);
    expect(memory()).toContain("Balance is -10");
    expect(memory()).toContain("Balance is 10");
    engine = null;
    expect((await upkeep().tidy(BOT.id)).note).toBe(NO_TEXT_ENGINE);
  });

  it("trims an over-budget MEMORY.md into memory/archive.md during tidy, even without expired or duplicate notes", async () => {
    ensureWorkspace(BOT.id);
    const big = Array.from({ length: 40 }, (_, i) => `- 2026-09-${String(1 + (i % 20)).padStart(2, "0")} · entry ${i} ${"x".repeat(700)}`);
    const before = `${big.join("\n")}\n`;
    expect(Buffer.byteLength(before, "utf8")).toBeGreaterThan(MEMORY_MAX_BYTES);
    writeMemoryFile(BOT.id, before);
    engine = null;
    const report = await upkeep().tidy(BOT.id);
    expect(report.archived).toBeGreaterThan(0);
    expect(report.overBudget).toBeUndefined();
    const after = memory();
    expect(memoryOverBudget(after)).toBe(false);
    const archived = readMemoryTopic(BOT.id, "archive.md") ?? "";
    expect(archived).toContain(` · moved ${TODAY}`);
    await flushMemoryJournal(BOT.id);
    const rows = readMemoryJournal(BOT.id, 10).filter((row) => row.actor === "upkeep" && row.via === "tidy");
    expect(rows.slice(0, 2).map((row) => row.path)).toEqual(["MEMORY.md", "memory/archive.md"]);
    expect(revertMemoryChange(BOT.id, rows[0]!.id).ok).toBe(true);
    expect(memory()).toBe(before);
  });

  it("reports overBudget and explains why when undated lines block auto-archiving during tidy", async () => {
    ensureWorkspace(BOT.id);
    const hand = Array.from({ length: MEMORY_MAX_LINES + 5 }, (_, i) => `- hand-written note ${i}`);
    writeMemoryFile(BOT.id, `${hand.join("\n")}\n`);
    engine = null;
    const report = await upkeep().tidy(BOT.id);
    expect(report.archived).toBeUndefined();
    expect(report.overBudget).toBe(true);
    expect(report.note).toContain("undated lines");
    expect(readMemoryTopic(BOT.id, "archive.md")).toBeNull();
  });

  it("skips archiving and rewriting MEMORY.md when a concurrent write commits before tidy's queued write", async () => {
    ensureWorkspace(BOT.id);
    const big = Array.from({ length: 40 }, (_, i) => `- 2026-09-${String(1 + (i % 20)).padStart(2, "0")} · entry ${i} ${"x".repeat(700)}`);
    const before = `${big.join("\n")}\n`;
    const concurrent = `${before}- 2026-09-26 · Saved while tidy waited\n`;
    writeMemoryFile(BOT.id, before);
    const loop = createMemoryUpkeep({
      bots: () => [BOT],
      bot: (id) => (id === BOT.id ? BOT : undefined),
      engine: () => null,
      busy: () => false,
      addToAboutMe: () => 0,
      sourceLabel: () => 'chat "Plans"',
      writing: (_id, write) => {
        writeMemoryFile(BOT.id, concurrent);
        return write();
      },
      quietMs: () => 60_000,
      tidyHour: () => 3,
      now: () => clock,
    });
    const report = await loop.tidy(BOT.id);
    expect(memory()).toBe(concurrent);
    expect(readMemoryTopic(BOT.id, "archive.md")).toBeNull();
    expect(report.archived).toBeUndefined();
    expect(report.overBudget).toBe(true);
    expect(report.note).toContain("notes changed while tidy-up waited to write");
    expect(report.note).not.toContain("protected notes");
  });

  it("runs the nightly tidy once a day after the hour, never while the bot is busy", async () => {
    ensureWorkspace(BOT.id);
    writeMemoryFile(BOT.id, "- 2026-09-01 · Trip · until 2026-09-02\n");
    const loop = upkeep();
    clock = new Date(2026, 8, 25, 2, 0);
    await loop.tick();
    expect(loop.status(BOT.id).lastTidy).toBeUndefined();
    clock = new Date(2026, 8, 25, 4, 0);
    busy = true;
    await loop.tick();
    expect(loop.status(BOT.id).lastTidy).toBeUndefined();
    busy = false;
    await loop.tick();
    expect(loop.status(BOT.id).lastTidy?.expired).toBe(1);
    const first = loop.status(BOT.id).lastTidy?.at;
    clock = new Date(2026, 8, 25, 23, 0);
    await loop.tick();
    expect(loop.status(BOT.id).lastTidy?.at).toBe(first);
    clock = new Date(2026, 8, 26, 9, 0);
    await loop.tick();
    expect(loop.status(BOT.id).lastTidy?.at).not.toBe(first);
  });

  it("defers capture while paused for a backup and runs it on resume", async () => {
    const loop = upkeep();
    answers.push(JSON.stringify([{ text: "Likes jazz", kind: "preference", evidence: "I like jazz" }]));
    loop.pause();
    loop.noteTurn(BOT.id, "t1", { person: "I like jazz", bot: "Nice, jazz is a great pick." });
    loop.flushThread("t1");
    await loop.idle();
    expect(prompts).toEqual([]);
    loop.resume();
    await loop.idle();
    expect(memory()).toContain("Likes jazz");
  });

  it("keeps turns still waiting at shutdown as ids and captures them after the next start", async () => {
    const pending = join(DATA_DIR, "memory-capture-pending.json");
    const jazz = { person: "I like jazz", bot: "Nice, jazz is a great pick.", turnId: "turn-1" };
    transcript.set("turn-1", jazz);
    const first = upkeep();
    first.noteTurn(BOT.id, "t1", jazz);
    first.noteTurn(BOT.id, "t2", { person: "I live in Pune", bot: "Noted" });
    first.noteTurn(BOT.id, "t3", { person: "My sister is Asha", bot: "Lovely", turnId: "turn-gone" });
    first.stop();
    await first.idle();
    expect(prompts).toEqual([]);
    const saved = readFileSync(pending, "utf8");
    expect(saved).not.toContain("jazz");
    expect(JSON.parse(saved)).toEqual({ batches: [
      { botId: BOT.id, threadId: "t1", turnIds: ["turn-1"] },
      { botId: BOT.id, threadId: "t3", turnIds: ["turn-gone"] },
    ] });

    answers.push(JSON.stringify([{ text: "Likes jazz", kind: "preference", evidence: "I like jazz" }]));
    const second = upkeep();
    second.start();
    expect(existsSync(pending)).toBe(false);
    second.flushThread("t1");
    second.flushThread("t3");
    await second.idle();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Person: I like jazz");
    expect(memory()).toContain("Likes jazz");
    second.stop();
    expect(existsSync(pending)).toBe(false);
  });

  it("saves two bots' waiting turns of one room thread as two batches", () => {
    const pending = join(DATA_DIR, "memory-capture-pending.json");
    const OTHER: UpkeepBot = { id: "bot-upkeep-other", name: "Pixel" };
    const two = createMemoryUpkeep({
      bots: () => [BOT, OTHER],
      bot: (id) => [BOT, OTHER].find((bot) => bot.id === id),
      engine: () => engine,
      busy: () => false,
      addToAboutMe: () => 0,
      sourceLabel: () => 'room "Launch"',
      restoreTurn: () => null,
      quietMs: () => 60_000,
      tidyHour: () => 3,
      now: () => clock,
    });
    two.noteTurn(BOT.id, "room-thread", { person: "a", bot: "b", turnId: "turn-a" });
    two.noteTurn(OTHER.id, "room-thread", { person: "a", bot: "c", turnId: "turn-b" });
    two.stop();
    expect(JSON.parse(readFileSync(pending, "utf8"))).toEqual({ batches: [
      { botId: BOT.id, threadId: "room-thread", turnIds: ["turn-a"] },
      { botId: OTHER.id, threadId: "room-thread", turnIds: ["turn-b"] },
    ] });
    rmSync(pending);
  });

  it("saves a batch deferred by a backup, bounds what it keeps, and skips a bot switched off since", async () => {
    const pending = join(DATA_DIR, "memory-capture-pending.json");
    const paused = upkeep();
    paused.pause();
    paused.noteTurn(BOT.id, "t1", { person: "I like jazz", bot: "Nice, jazz is a great pick.", turnId: "turn-1" });
    paused.flushThread("t1");
    paused.stop();
    expect(JSON.parse(readFileSync(pending, "utf8"))).toEqual({ batches: [{ botId: BOT.id, threadId: "t1", turnIds: ["turn-1"] }] });
    rmSync(pending);

    const busy = upkeep();
    const last = MAX_PENDING_THREADS + 4;
    for (let i = 0; i <= last; i += 1) busy.noteTurn(BOT.id, `many-${i}`, { person: `fact ${i}`, bot: "ok", turnId: `turn-${i}` });
    busy.stop();
    const saved = JSON.parse(readFileSync(pending, "utf8")) as { batches: { threadId: string }[] };
    expect(saved.batches).toHaveLength(MAX_PENDING_THREADS);
    expect(saved.batches.at(-1)?.threadId).toBe(`many-${last}`);

    BOT.memoryUpkeep = false;
    transcript.set(`turn-${last}`, { person: `fact ${last}`, bot: "ok" });
    const next = upkeep();
    next.start();
    next.flushThread(`many-${last}`);
    await next.idle();
    expect(prompts).toEqual([]);
    expect(existsSync(pending)).toBe(false);
    next.stop();
  });
});
