import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Notification } from "../notify.ts";
import { createSkillIntegrityNotices, type BlockedSkill } from "./skill-integrity-notices.ts";

const dirs: string[] = [];
const bot = { id: "bot-scout", name: "Scout", threadId: "thread-scout" };
const blocked = (name: string, sha = "a".repeat(64), source = "library"): BlockedSkill => ({
  name, sha256: sha, source, blocked: true,
});

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-skill-notices-"));
  dirs.push(dataDir);
  const sent: Notification[] = [];
  const rows: Array<{ threadId: string; message: { role: string; kind: string; tool?: { name?: string } } }> = [];
  const store = {
    appendMessage: (threadId: string, message: { role: string; kind: string; tool?: { name?: string } }) => {
      rows.push({ threadId, message });
      return { ...message, id: `m${rows.length}`, at: rows.length };
    },
  } as never;
  const notices = createSkillIntegrityNotices({ dataDir, store, notify: (notification) => sent.push(notification) });
  return { dataDir, sent, rows, store, notices };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("blocked skill notices", () => {
  it("reports a blocked skill once in chat and in the feed, and again only after it was intact and broke again", () => {
    const { sent, rows, notices } = setup();
    notices.notice(bot, [blocked("audit")]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "notice", botId: bot.id, botName: bot.name, threadId: bot.threadId });
    expect(sent[0]!.body).toContain("audit");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      threadId: bot.threadId,
      message: { role: "bot", kind: "activity", tool: { name: expect.stringContaining("audit"), ok: true } },
    });

    notices.notice(bot, [blocked("audit")]);
    expect(sent).toHaveLength(1);
    expect(rows).toHaveLength(1);

    notices.notice(bot, [{ ...blocked("audit"), blocked: undefined }]);
    notices.notice(bot, [blocked("audit")]);
    expect(sent).toHaveLength(2);
    expect(rows).toHaveLength(2);
  });

  it("keeps the record across a restart", () => {
    const { dataDir, sent, store, notices } = setup();
    notices.notice(bot, [blocked("audit")]);
    const restarted: Notification[] = [];
    createSkillIntegrityNotices({ dataDir, store, notify: (notification) => restarted.push(notification) }).notice(bot, [blocked("audit")]);
    expect(sent).toHaveLength(1);
    expect(restarted).toHaveLength(0);
  });

  it("reports a new revision of the same skill", () => {
    const { sent, notices } = setup();
    notices.notice(bot, [blocked("audit")]);
    notices.notice(bot, [blocked("audit", "b".repeat(64))]);
    expect(sent).toHaveLength(2);
  });

  it("leaves the notification feed alone when the bot has notifications off", () => {
    const { sent, rows, notices } = setup();
    notices.notice({ ...bot, notifications: false }, [blocked("audit")]);
    expect(sent).toHaveLength(0);
    expect(rows).toHaveLength(1);
  });

  it("names the first few of many and counts the rest", () => {
    const { sent, notices } = setup();
    notices.notice(bot, ["alpha", "bravo", "charlie", "delta", "echo"].map((name) => blocked(name)));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("alpha, bravo, charlie and 2 more");
  });

  it("ignores a malformed record and reports again", () => {
    const { dataDir, store } = setup();
    mkdirSync(join(dataDir, "skill-state"), { recursive: true });
    writeFileSync(join(dataDir, "skill-state", "blocked-skill-notices.json"), "{not json");
    const sent: Notification[] = [];
    createSkillIntegrityNotices({ dataDir, store, notify: (notification) => sent.push(notification) }).notice(bot, [blocked("audit")]);
    expect(sent).toHaveLength(1);
  });

  it("drops a deleted bot's record", () => {
    const { dataDir, sent, store } = setup();
    const gone = { id: "bot-gone", name: "Gone", threadId: "thread-gone" };
    createSkillIntegrityNotices({ dataDir, store, notify: () => {} }).notice(gone, [blocked("audit")]);
    createSkillIntegrityNotices({ dataDir, store, botExists: (id) => id !== gone.id, notify: (notification) => sent.push(notification) })
      .notice(bot, [blocked("audit")]);
    const saved = JSON.parse(readFileSync(join(dataDir, "skill-state", "blocked-skill-notices.json"), "utf8")) as { bots: Record<string, string[]> };
    expect(Object.keys(saved.bots)).toEqual([bot.id]);
    expect(sent).toHaveLength(1);
  });

  it("still records when the notification cannot be sent", () => {
    const { dataDir, sent, store } = setup();
    let calls = 0;
    const failing = createSkillIntegrityNotices({ dataDir, store, notify: () => { calls += 1; throw new Error("no window"); } });
    failing.notice(bot, [blocked("audit")]);
    expect(calls).toBe(1);
    createSkillIntegrityNotices({ dataDir, store, notify: (notification) => sent.push(notification) }).notice(bot, [blocked("audit")]);
    expect(sent).toHaveLength(0);
  });

  it("retries chat delivery on later listings when appendMessage fails", () => {
    const { dataDir, sent } = setup();
    let fail = true;
    const rows: string[] = [];
    const store = {
      appendMessage: (_threadId: string, message: { tool?: { name?: string } }) => {
        if (fail) throw new Error("disk full");
        rows.push(message.tool?.name ?? "");
        return { id: `m${rows.length}`, at: rows.length };
      },
    } as never;
    const notices = createSkillIntegrityNotices({ dataDir, store, notify: (notification) => sent.push(notification) });
    notices.notice({ ...bot, notifications: false }, [blocked("audit")]);
    expect(rows).toHaveLength(0);

    fail = false;
    createSkillIntegrityNotices({ dataDir, store, notify: (notification) => sent.push(notification) })
      .notice({ ...bot, notifications: false }, [blocked("audit")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("audit");

    createSkillIntegrityNotices({ dataDir, store, notify: (notification) => sent.push(notification) })
      .notice({ ...bot, notifications: false }, [blocked("audit")]);
    expect(rows).toHaveLength(1);
  });
});
