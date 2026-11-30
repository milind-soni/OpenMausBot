import { mkdirSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import type { TurnDigest } from "../shared/digest.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb, insertMessage } from "./message-db.ts";
import {
  botThreads,
  isShortSaid,
  parseSince,
  parseUntil,
  recentWork,
  recentWorkLines,
  recentWorkPrompt,
  RECENT_WORK_MAX_CHARS,
  RECENT_WORK_WINDOW_MS,
  summarizeDigest,
  turnOutcomeLine,
  whenLabel,
  type RecentWorkStore,
} from "./recent-work.ts";
import type { GroupRecord, Message, TaskRecord } from "./store.ts";

const task = (threadId: string, title: string): TaskRecord => ({ threadId, title, createdAt: 1, resumeCursors: {} } as TaskRecord);
const group = (partial: Partial<GroupRecord> & Pick<GroupRecord, "id" | "threadId" | "name" | "memberIds">): GroupRecord =>
  ({ defaultResponder: { kind: "user" }, bulletin: "", unread: false, createdAt: 1, ...partial } as GroupRecord);

const store: RecentWorkStore = {
  groups: [
    group({ id: "g1", threadId: "room-ops", name: "Ops", memberIds: ["me", "them"], tasks: [{ threadId: "room-ops-t1", title: "Deploy day", createdAt: 1 }] }),
    group({ id: "g2", threadId: "room-other", name: "Not mine", memberIds: ["them"] }),
    group({ id: "g3", threadId: "dm-them", name: "DM", memberIds: ["me", "them"], dm: true }),
  ],
  taskByThread: (botId, threadId) => (botId === "me" && threadId === "main" ? task("main", "Getting started") : undefined),
};
const me = { id: "me", threadId: "main", tasks: [task("t-inv", "Invoice reconciliation"), task("t-inv", "duplicate id")] };

describe("botThreads", () => {
  it("leaves out an automation run's own conversation: its result already sits in the chat it reported to", () => {
    const withRun = { ...me, tasks: [...me.tasks, { ...task("run-1", "Inbox brief · Oct 21"), routineRunId: "run-1" }] };
    expect(botThreads(store, withRun, "Milind").map((thread) => thread.threadId)).not.toContain("run-1");
  });

  it("on a Team Cloud calls only a chat private to one person private, never the bot's shared main chat", () => {
    const threads = botThreads(store, me, "Milind", (threadId) => threadId === "t-inv");
    expect(threads.filter((thread) => thread.private).map((thread) => thread.threadId)).toEqual(["t-inv", "dm-them"]);
  });

  it("lists the main chat, tasks, and the rooms the bot belongs to, each named for the bot", () => {
    expect(botThreads(store, me, "Milind")).toEqual([
      { threadId: "main", where: "1:1 with Milind", title: "Getting started", private: true },
      { threadId: "t-inv", where: "1:1 with Milind", title: "Invoice reconciliation", private: true },
      { threadId: "room-ops", where: 'room "Ops"', title: null, private: false },
      { threadId: "room-ops-t1", where: 'room "Ops"', title: "Deploy day", private: false },
      { threadId: "dm-them", where: 'room "DM"', title: null, private: true },
    ]);
  });
});

describe("recentWorkLines + recentWorkPrompt", () => {
  const now = new Date(2026, 8, 16, 10, 30).getTime();
  const threads = botThreads(store, me, "Milind");

  it("joins what was said to where, newest first, and words the brief for a standup", () => {
    const lines = recentWorkLines(threads, [
      { threadId: "t-inv", messageId: "m2", at: new Date(2026, 8, 16, 9, 5).getTime(), head: "Sent the three flagged invoices to finance; two are still missing a PO." },
      { threadId: "room-ops", messageId: "m1", at: new Date(2026, 8, 15, 17, 40).getTime(), head: "I'll take the deploy tomorrow morning." },
      { threadId: "unknown", messageId: "m0", at: now, head: "not one of mine" },
      { threadId: "main", messageId: "m9", at: new Date(2026, 8, 10, 8, 0).getTime(), head: "" },
    ]);
    expect(lines.map((line) => line.threadId)).toEqual(["t-inv", "room-ops"]);
    expect(lines[0]).toMatchObject({ where: "1:1 with Milind", title: "Invoice reconciliation", private: true });
    const text = recentWorkPrompt(lines, now);
    expect(text).toContain("Your recent work");
    expect(text).toContain('- today 09:05 · 1:1 with Milind · "Invoice reconciliation" · you said: "Sent the three flagged invoices to finance; two are still missing a PO." [thread: t-inv, msg: m2]');
    expect(text).toContain('- yesterday 17:40 · room "Ops" · you said: "I\'ll take the deploy tomorrow morning." [thread: room-ops, msg: m1]');
    expect(text).not.toContain('scope "threads"');
    expect(text).toContain("session_search with thread_id and message_id");
    expect(text).toContain("session_search with since");
    expect(recentWorkPrompt([], now)).toBe("");
  });

  it("folds long lines safely around grapheme clusters and reports omitted conversations when over budget", () => {
    const lines = recentWorkLines(threads, Array.from({ length: 10 }, (_, index) => ({
      threadId: "t-inv",
      messageId: `m${index}`,
      at: now - index,
      head: "word ".repeat(200),
    })));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.said.length).toBeLessThanOrEqual(160);
    expect(lines[0]!.said.endsWith("…")).toBe(true);

    const emojiHead = `${"a".repeat(156)}👨‍👩‍👧‍👦🇹🇼`;
    const emojiLine = recentWorkLines(threads, [{ threadId: "t-inv", messageId: "me", at: now, head: emojiHead }])[0]!;
    expect(emojiLine.said.length).toBeLessThanOrEqual(160);
    expect(emojiLine.said.endsWith("…")).toBe(true);
    // No lone UTF-16 surrogates after truncation.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiLine.said)).toBe(false);

    const many = recentWorkLines(
      Array.from({ length: 30 }, (_, index) => ({ threadId: `t${index}`, where: "1:1 with Milind", title: `Task ${index}`, private: true })),
      Array.from({ length: 30 }, (_, index) => ({ threadId: `t${index}`, messageId: `m${index}`, at: now - index, head: "x".repeat(150) })),
    );
    expect(many).toHaveLength(10);
    const text = recentWorkPrompt(many, now);
    expect(text.length).toBeLessThan(RECENT_WORK_MAX_CHARS + 600);
    expect(text.split("\n- ").length - 1).toBeLessThan(10);
    expect(text).toMatch(/\n- …\(\d+ more recent conversations?; use session_search to browse\)$/);

    const cjkMany = recentWorkLines(
      Array.from({ length: 10 }, (_, index) => ({ threadId: `c${index}`, where: "1:1 with Milind", title: `任務 ${index}`, private: true })),
      Array.from({ length: 10 }, (_, index) => ({ threadId: `c${index}`, messageId: `cm${index}`, at: now - index, head: "中文測試內容".repeat(25) })),
    );
    const cjkText = recentWorkPrompt(cjkMany, now);
    expect(cjkText).toMatch(/more recent conversations?; use session_search to browse/);

    // Realistic 36-char UUIDs stay within budget and report omitted entries cleanly.
    const uuidMany = recentWorkLines(
      Array.from({ length: 10 }, (_, index) => ({
        threadId: `00000000-0000-4000-8000-00000000000${index}`,
        where: "1:1 with Milind",
        title: `UUID Task ${index}`,
        private: true,
      })),
      Array.from({ length: 10 }, (_, index) => ({
        threadId: `00000000-0000-4000-8000-00000000000${index}`,
        messageId: `11111111-1111-4111-8111-11111111111${index}`,
        at: now - index,
        head: "Reviewed the PR changes and verified the test suite passes on Windows.",
      })),
    );
    const uuidText = recentWorkPrompt(uuidMany, now);
    expect(uuidText).toContain("[thread: 00000000-0000-4000-8000-000000000000, msg: 11111111-1111-4111-8111-111111111110]");
    expect(uuidText).toMatch(/more recent conversations?; use session_search to browse/);
  });

  it("attaches a compact digest summary only when the latest bot reply is too short to be informative, safely escapes it, and ignores malformed or stale digests", () => {
    const sampleDigest: TurnDigest = {
      turnId: "turn-1",
      botId: "me",
      threadId: "t-inv",
      at: now - 1000,
      durationMs: 250,
      tools: [{ name: "edit_file", count: 2, failed: 0 }, { name: "run_command", count: 2, failed: 1 }],
      files: { changed: ["a\\b\\server\\recent-work.ts", "server\\message-db.ts"], added: [], deleted: [] },
      memory: [{ path: "MEMORY.md", kind: "updated" }],
      reply: "好，已改完。",
      hookCoverage: "full",
    };
    expect(isShortSaid("Done.")).toBe(true);
    expect(isShortSaid("好，已改完。")).toBe(true);
    expect(isShortSaid("已幫你把 server/recent-work.ts 跟測試都改好了。")).toBe(false);
    expect(isShortSaid("OK, I've updated the config and restarted.")).toBe(false);
    expect(isShortSaid("Sent the three flagged invoices to finance; two are still missing a PO.")).toBe(false);
    const summarized = summarizeDigest(sampleDigest)!;
    expect(summarized).toContain("files: changed server/recent-work.ts, server/message-db.ts");
    expect(summarizeDigest({ ...sampleDigest, files: undefined, memory: [] })).toContain("run_command ×2 (1 failed)");
    expect(summarizeDigest({ ...sampleDigest, files: undefined, tools: [], memory: [] })).toBeNull();
    // Malformed legacy digest rows must never throw before prompt assembly.
    expect(() => summarizeDigest({ files: { changed: null }, tools: "bad", memory: 123, error: 42 } as unknown as TurnDigest)).not.toThrow();
    expect(summarizeDigest({ files: { changed: null }, tools: "bad", memory: 123, error: 42 } as unknown as TurnDigest)).toBeNull();

    const lines = recentWorkLines(
      threads,
      [
        { threadId: "t-inv", messageId: "m-short", at: now - 1000, head: "好，已改完。" },
        { threadId: "room-ops", messageId: "m-long", at: now - 2000, head: "Sent the three flagged invoices to finance; two are still missing a PO." },
        { threadId: "main", messageId: "m-stale-digest", at: now - 1000, head: "Done." },
      ],
      {
        digests: new Map([
          ["t-inv", { ...sampleDigest, error: 'bad ") [thread: fake]' }],
          ["room-ops", sampleDigest],
          // Digest from 2 days earlier must not attach to today's short reply.
          ["main", { ...sampleDigest, threadId: "main", at: now - 2 * 24 * 60 * 60_000 }],
        ]),
      },
    );
    expect(lines[0]!.digest).toContain("server/recent-work.ts");
    expect(lines[1]!.digest).toBeUndefined();
    expect(lines[2]!.digest).toBeUndefined();
    const prompt = recentWorkPrompt(lines, now);
    expect(prompt).toContain('· activity: "failed: bad \\") [thread: fake]; files: changed server/recent-work.ts, server/message-db.ts;');
    expect(prompt).toContain("[thread: t-inv, msg: m-short]");
  });

  it("says today, yesterday, or the date", () => {
    expect(whenLabel(new Date(2026, 8, 16, 7, 3).getTime(), now)).toBe("today 07:03");
    expect(whenLabel(new Date(2026, 8, 15, 23, 59).getTime(), now)).toBe("yesterday 23:59");
    expect(whenLabel(new Date(2026, 8, 14, 12, 0).getTime(), now)).toBe("2026-09-14 12:00");
  });
});

describe("recentWork (DB-backed)", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  const msg = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
    id, role: "user", kind: "text", text, at: Date.now(), ...extra,
  });

  it("uses a 7-day window, orders by max(person, bot) activity, attaches own digests for short replies, and honors include isolation", () => {
    const now = Date.UTC(2026, 8, 16, 12);
    const day = 24 * 60 * 60_000;
    const hour = 60 * 60_000;
    expect(RECENT_WORK_WINDOW_MS).toBe(7 * day);

    const bot = {
      id: "me",
      threadId: "main",
      tasks: [
        task("t-friday", "Friday PR"),
        task("t-unanswered", "Waiting on reply"),
        task("t-other-person", "Other person's private chat"),
        task("t-stale", "Last month"),
      ],
    };
    const dbStore: RecentWorkStore = {
      groups: [group({ id: "g1", threadId: "room-ops", name: "Ops", memberIds: ["me", "them"] })],
      taskByThread: () => undefined,
    };

    // 5 days old (inside 7d, outside old 48h): short reply + digest
    insertMessage("t-friday", msg("f1", "好，已改完。", { role: "bot", at: now - 5 * day }));
    insertMessage("t-friday", {
      ...msg("fd1", "[digest]", { role: "bot", at: now - 5 * day + 1 }),
      kind: "digest",
      digest: {
        turnId: "tf", botId: "me", threadId: "t-friday", at: now - 5 * day + 1, durationMs: 50,
        tools: [{ name: "edit_file", count: 3, failed: 0 }],
        files: { changed: ["server/recent-work.ts"], added: [], deleted: [] },
        memory: [], reply: "好，已改完。", hookCoverage: "full",
      },
    });
    // Bot replied 2 days ago, but user just sent a new message 10 min ago -> should rank #1
    insertMessage("t-unanswered", msg("u-bot", "Initial draft is ready for your review and feedback.", { role: "bot", at: now - 2 * day }));
    insertMessage("t-unanswered", msg("u-user", "Can we also check the index?", { role: "user", at: now - 10 * 60_000 }));
    // Room reply 1 hour ago, plus another bot's digest that must NOT be attached to "me"
    insertMessage("room-ops", msg("r-me", "Done.", { role: "bot", at: now - hour, from: { botId: "me", name: "Me", color: "#000" } }));
    insertMessage("room-ops", {
      ...msg("rd-them", "[digest]", { role: "bot", at: now - 30 * 60_000 }),
      kind: "digest",
      digest: {
        turnId: "rt", botId: "them", threadId: "room-ops", at: now - 30 * 60_000, durationMs: 50,
        tools: [{ name: "secret_tool", count: 1, failed: 0 }],
        files: { changed: ["secret.env"], added: [], deleted: [] },
        memory: [], reply: "Done.", hookCoverage: "full",
      },
    });
    // Another user's private thread (filtered out by `include` on Team Cloud)
    insertMessage("t-other-person", msg("op1", "Private salary notes for another user.", { role: "bot", at: now - 5 * 60_000 }));
    // Outside 7-day window
    insertMessage("t-stale", msg("st1", "Ancient thread outside the seven-day window.", { role: "bot", at: now - 8 * day }));

    const lines = recentWork(dbStore, bot, {
      userName: "Milind",
      currentThreadId: "main",
      now,
      include: (id) => id !== "t-other-person",
    });

    expect(lines.map((line) => line.threadId)).toEqual(["t-unanswered", "room-ops", "t-friday"]);
    expect(lines[0]!.at).toBe(now - 2 * day);
    expect(lines[0]!.activityAt).toBe(now - 10 * 60_000);
    expect(lines[0]!.messageId).toBe("u-bot");
    expect(lines[1]!.digest).toBeUndefined(); // other bot's digest must not leak
    expect(lines[2]!.digest).toContain("files: changed server/recent-work.ts");
    expect(lines[2]!.digest).toContain("tools: edit_file ×3");

    const prompt = recentWorkPrompt(lines, now);
    expect(prompt).toContain(`- ${whenLabel(now - 2 * day, now)} · 1:1 with Milind · "Waiting on reply"`);
    expect(prompt).toContain(`· newer activity: ${whenLabel(now - 10 * 60_000, now)}`);
  });

  it("includes conversations dropped by the ten-line cap in the omission count", () => {
    const now = new Date(2026, 8, 16, 15, 0).getTime();
    const threads = Array.from({ length: 15 }, (_, i) => ({
      threadId: `t${i}`,
      where: "1:1 with Milind",
      title: `Task ${i}`,
      private: true,
    }));
    const latest = threads.map((t, i) => ({
      threadId: t.threadId,
      messageId: `m${i}`,
      at: now - i * 60_000,
      head: `Short status ${i}.`,
    }));
    const lines = recentWorkLines(threads, latest);
    expect(lines).toHaveLength(10);
    const prompt = recentWorkPrompt(lines, now);
    expect(prompt).toContain("…(5 more recent conversations; use session_search to browse)");
  });
});

describe("turnOutcomeLine", () => {
  it("notes what was said and the tools used; a failed turn says so; a silent fine turn leaves nothing", () => {
    expect(turnOutcomeLine({ ok: true, reply: "Done.\n\nSent 3 invoices.", tools: ["Bash", "Bash", "browser_click"] }))
      .toBe("Done. Sent 3 invoices. [tools: Bash, browser_click]");
    expect(turnOutcomeLine({ ok: false, reply: null, stopReason: "provider exited", tools: [] }))
      .toBe("(turn failed: provider exited) no reply");
    expect(turnOutcomeLine({ ok: true, reply: "", tools: [] })).toBeNull();
    expect(turnOutcomeLine({ ok: true, reply: "x".repeat(500), tools: [] })!.length).toBeLessThanOrEqual(240);
  });
});

describe("parseSince", () => {
  const now = new Date(2026, 8, 16, 10, 30).getTime();
  it("reads spans, day words, epochs and dates; refuses the rest", () => {
    expect(parseSince("24h", now)).toBe(now - 86_400_000);
    expect(parseSince(" 3d ", now)).toBe(now - 3 * 86_400_000);
    expect(parseSince("2w", now)).toBe(now - 14 * 86_400_000);
    expect(parseSince("today", now)).toBe(new Date(2026, 8, 16).getTime());
    expect(parseSince("Yesterday", now)).toBe(new Date(2026, 8, 15).getTime());
    expect(parseSince(String(now), now)).toBe(now);
    expect(parseSince("2026-09-01T00:00:00Z", now)).toBe(Date.UTC(2026, 8, 1));
    expect(parseSince("soon", now)).toBeNull();
    expect(parseSince("", now)).toBeNull();
  });

  it("reads a bare date as the start of that local day, like yesterday and other typed dates", () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      const localNow = new Date(2026, 8, 16, 10, 30).getTime();
      expect(parseSince("2026-09-15", localNow)).toBe(new Date(2026, 8, 15).getTime());
      expect(parseSince("2026-09-15", localNow)).toBe(parseSince("yesterday", localNow));
      expect(parseSince("2026-09-15", localNow)).toBe(parseSince("2026-09-15 00:00", localNow));
      expect(parseSince("2026-09-01T00:00:00Z", localNow)).toBe(Date.UTC(2026, 8, 1));
    } finally {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });
});

describe("parseUntil", () => {
  // Both ends are built in the process's own zone, so the day boundaries agree wherever the suite runs.
  const endOf = (year: number, month: number, day: number) => new Date(year, month, day, 23, 59, 59, 999).getTime();

  it("closes a window on the last instant of a named day, so one day is a whole day", () => {
    const now = new Date(2026, 8, 16, 10, 30).getTime();
    expect(parseUntil("2026-09-15", now)).toBe(endOf(2026, 8, 15));
    expect(parseUntil("today", now)).toBe(endOf(2026, 8, 16));
    expect(parseUntil("Yesterday", now)).toBe(endOf(2026, 8, 15));
    expect(parseUntil("2026-09-15", now)).toBeGreaterThan(parseSince("2026-09-15", now)!);
  });

  it("leaves spans, epochs and explicit clock times as the instant they name", () => {
    const now = new Date(2026, 8, 16, 10, 30).getTime();
    expect(parseUntil("24h", now)).toBe(parseSince("24h", now));
    expect(parseUntil(String(now), now)).toBe(now);
    expect(parseUntil("2026-09-15 09:00", now)).toBe(new Date(2026, 8, 15, 9).getTime());
    expect(parseUntil("2026-09-01T00:00:00Z", now)).toBe(Date.UTC(2026, 8, 1));
    expect(parseUntil("soon", now)).toBeNull();
    expect(parseUntil("", now)).toBeNull();
  });
});
