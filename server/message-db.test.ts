import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb,
  deleteThread,
  deleteThreads,
  indexMemoryFile,
  indexedMemoryFiles,
  insertMessage,
  insertNotificationLog,
  lastRowAt,
  liveAppRows,
  LIVE_APP_ROWS_SQL,
  latestMessageAts,
  latestPersonLineAts,
  optionCardsForTools,
  openCardRows,
  logNotification,
  openRescueMessages,
  openSubagentMessages,
  OPEN_SUBAGENT_MESSAGES_SQL,
  LATEST_SAID_BY_BOT_SQL,
  latestSaidByBot,
  markNotificationLogRead,
  prepared,
  readMessage,
  readMessageText,
  recentMessages,
  recentNotificationLog,
  recallMemory,
  removeMemoryFile,
  readThread,
  readThreadTail,
  recallMessages,
  searchMessages,
  setActiveLeaf,
  attachmentNameIndex,
  threadsReferencing,
  threadsWithCardsSince,
  updateMessage, describeMissingFts5 } from "./message-db.ts";
import type { NotificationLogEntry } from "../shared/notification.ts";
import { withPeerProvenance } from "./peer-provenance.ts";
import { Store, type Message } from "./store.ts";
import type { ModelSelection } from "./contracts.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const legacy = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);
const msg = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
  id,
  role: "user",
  kind: "text",
  text,
  at: Date.now(),
  ...extra,
});
const UPLOAD_A = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d.png";
const UPLOAD_B = "9e8d7c6b-5a49-4f3e-ab1a-0c9d8e7f6a5b.jpg";
const storedUpload = (name: string): NonNullable<Message["attachments"]>[number] => ({
  kind: "file",
  path: join(DATA_DIR, "attachments", name),
  mime: "application/pdf",
  name: "notes.pdf",
});

describe("message-db", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("persists inserts, updates, and the active leaf across a reopen", () => {
    insertMessage("t1", msg("m1", "hello"));
    insertMessage("t1", msg("m2", "world"));
    setActiveLeaf("t1", "m2");
    updateMessage("t1", msg("m1", "hello, edited"));

    closeMessageDb();
    const thread = readThread("t1", legacy("t1"));
    expect(thread.messages.map((m) => m.text)).toEqual(["hello, edited", "world"]);
    expect(thread.activeLeafId).toBe("m2");
  });

  it("lists the live pages, newest first, up to the limit", () => {
    const app = (id: string, live?: true) => msg(id, "", { role: "bot", kind: "app", app: { title: "Sales", doc: `d-${id}`, rev: 0, ...(live ? { live } : {}) } } as Partial<Message>);
    insertMessage("t1", app("a1", true));
    insertMessage("t1", app("a2"));
    insertMessage("t2", app("a3", true));
    insertMessage("t2", msg("m1", "{\"app\":{\"live\":true}}"));
    expect(liveAppRows()).toEqual([{ threadId: "t2", messageId: "a3" }, { threadId: "t1", messageId: "a1" }]);
    expect(liveAppRows(1)).toEqual([{ threadId: "t2", messageId: "a3" }]);
  });

  it("reads the live pages through the app rows' index, in the order a whole-table read gives", () => {
    const app = (id: string, live: boolean) => msg(id, "", { role: "bot", kind: "app", app: { title: "Page", doc: `d-${id}`, rev: 0, ...(live ? { live: true } : {}) } } as Partial<Message>);
    for (let i = 0; i < 60; i++) {
      insertMessage(`t${i % 7}`, msg(`m${i}`, `line ${i}`));
      insertMessage(`t${i % 5}`, app(`a${i}`, i % 3 !== 0));
    }
    updateMessage("t0", app("a0", true));
    const unindexed = LIVE_APP_ROWS_SQL.replace(" INDEXED BY messages_app", "");
    expect(unindexed).not.toBe(LIVE_APP_ROWS_SQL);
    for (const limit of [1, 10, 100]) expect(liveAppRows(limit)).toEqual(prepared(unindexed).all(limit).map((row) => ({ ...row })));
    const plan = (sql: string) => (prepared(`EXPLAIN QUERY PLAN ${sql}`).all(50) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    expect(plan(LIVE_APP_ROWS_SQL)).toContain("USING INDEX messages_app");
  });

  it("finds the first-reply rescue rows that never settled or ended", () => {
    const rescue = (id: string, state: Record<string, true> = {}) => msg(id, "", {
      role: "bot", kind: "activity",
      tool: { name: "notice: Maus hasn't heard back from OpenCode yet.", ok: true,
        rescue: { botId: "b", threadId: "t1", turnId: id, instanceId: "opencodeGo", ai: "OpenCode", ...state } },
    });
    insertMessage("t1", rescue("open"));
    insertMessage("t1", rescue("settled", { settled: true }));
    insertMessage("t1", rescue("over", { over: true }));
    insertMessage("t1", msg("plain", "", { role: "bot", kind: "activity", tool: { name: "notice: something else", ok: true } }));
    expect(openRescueMessages().map((hit) => [hit.threadId, hit.message.id])).toEqual([["t1", "open"]]);
  });

  it("indexes only running helpers, including upgrades, status changes and deletions", () => {
    const helper = (id: string, status: "running" | "done" | "failed") => msg(id, "", {
      role: "bot", kind: "subagent",
      subagent: { agentId: id, parentItemId: id, description: id, status, startedAt: 1, entries: [] },
    });
    insertMessage("t1", helper("running", "running"));
    insertMessage("t1", helper("done", "done"));
    insertMessage("t2", helper("failed", "failed"));
    insertMessage("t2", { ...helper("ordinary", "running"), kind: "text" });
    insertMessage("t2", msg("missing", "", { kind: "subagent" }));
    prepared("DROP INDEX messages_open_subagent").run();
    const before = openSubagentMessages();
    closeMessageDb();
    expect(openSubagentMessages()).toEqual(before);
    expect(before.map(({ threadId, message }) => [threadId, message.id])).toEqual([["t1", "running"]]);
    const plan = prepared(`EXPLAIN QUERY PLAN ${OPEN_SUBAGENT_MESSAGES_SQL}`).all() as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join("\n")).toContain("USING INDEX messages_open_subagent");

    updateMessage("t1", helper("running", "done"));
    updateMessage("t2", helper("failed", "running"));
    expect(openSubagentMessages().map(({ message }) => message.id)).toEqual(["failed"]);
    deleteThread("t2");
    expect(openSubagentMessages()).toEqual([]);
    closeMessageDb();
    expect(openSubagentMessages()).toEqual([]);
  });

  it("imports a legacy JSON thread file exactly once", () => {
    writeFileSync(
      legacy("t2"),
      JSON.stringify({ activeLeafId: "b", messages: [msg("a", "from json"), msg("b", "second")] }),
    );
    const imported = readThread("t2", legacy("t2"));
    expect(imported.messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(imported.activeLeafId).toBe("b");
    expect(existsSync(legacy("t2"))).toBe(false);
    expect(existsSync(`${legacy("t2")}.imported`)).toBe(true);

    deleteThread("t2");
    expect(readThread("t2", legacy("t2")).messages).toEqual([]);
  });

  it("imports a pre-branching flat array file", () => {
    writeFileSync(legacy("t3"), JSON.stringify([msg("a", "one"), msg("b", "two")]));
    const imported = readThread("t3", legacy("t3"));
    expect(imported.messages).toHaveLength(2);
    expect(imported.activeLeafId).toBeNull();
  });

  it("migrates known legacy transcripts at Store startup so search sees unopened tasks", () => {
    const initial = new Store(selection);
    const bot = initial.createBot({}, { seedMessages: false });
    closeMessageDb();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(DATA_DIR, `messages.db${suffix}`), { force: true });
    writeFileSync(legacy(bot.threadId), JSON.stringify([msg("old", "find this unopened legacy conversation")]));

    new Store(selection);
    expect(searchMessages("unopened legacy")).toMatchObject([{ threadId: bot.threadId, messageId: "old" }]);
    expect(existsSync(`${legacy(bot.threadId)}.imported`)).toBe(true);
  });

  // Windows will not delete a file SQLite holds open.
  it.skipIf(process.platform === "win32")("opens the database again when its file was deleted under it, looking at most once a second", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      insertMessage("t-gone", msg("m1", "before"));
      for (const suffix of ["", "-wal", "-shm"]) rmSync(join(DATA_DIR, `messages.db${suffix}`), { force: true });
      clock.mockReturnValue(now + 1_000);
      insertMessage("t-gone", msg("m2", "after"));
      expect(existsSync(join(DATA_DIR, "messages.db"))).toBe(true);
      expect(readThread("t-gone", legacy("t-gone")).messages.map((m) => m.id)).toEqual(["m2"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("stores transcripts with owner-only permissions", () => {
    insertMessage("private", msg("m1", "secret"));
    if (process.platform !== "win32") {
      expect(statSync(join(DATA_DIR, "messages.db")).mode & 0o777).toBe(0o600);
    }
  });

  it("deleteThread removes rows and state", () => {
    insertMessage("t4", msg("m1", "gone soon"));
    setActiveLeaf("t4", "m1");
    deleteThread("t4");
    const thread = readThread("t4", legacy("t4"));
    expect(thread.messages).toEqual([]);
    expect(thread.activeLeafId).toBeNull();
  });

  it("deleteThreads removes every listed thread's rows, state and followups in one transaction and leaves the rest", () => {
    for (const id of ["b1", "b2", "keep"]) {
      insertMessage(id, msg("m1", `text of ${id}`));
      setActiveLeaf(id, "m1");
    }
    deleteThreads(["b1", "b2", "never-existed"]);
    for (const id of ["b1", "b2"]) {
      const thread = readThread(id, legacy(id));
      expect(thread.messages).toEqual([]);
      expect(thread.activeLeafId).toBeNull();
    }
    expect(readThread("keep", legacy("keep")).messages).toHaveLength(1);
    expect(() => deleteThreads([])).not.toThrow();
  });

  it("deleteThreads rolls the whole batch back when any statement fails", () => {
    for (const id of ["r1", "r2"]) {
      insertMessage(id, msg("m1", `text of ${id}`));
      setActiveLeaf(id, "m1");
    }
    // A second connection makes the last statement for r2 fail, after r1 was fully deleted.
    const breaker = new DatabaseSync(join(DATA_DIR, "messages.db"));
    breaker.exec(`CREATE TRIGGER boom BEFORE DELETE ON thread_state WHEN old.thread_id = 'r2'
      BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    expect(() => deleteThreads(["r1", "r2"])).toThrow("boom");
    const counts = breaker.prepare("SELECT thread_id, count(*) AS n FROM messages GROUP BY thread_id ORDER BY thread_id").all();
    breaker.close();
    expect(counts.map((row) => ({ ...row }))).toEqual([{ thread_id: "r1", n: 1 }, { thread_id: "r2", n: 1 }]);
  });

  it("threadsReferencing answers a stored upload's name from the index: a patch-added name is found and a patch-removed one is not", () => {
    insertMessage("t1", msg("m1", "hello", { attachments: [storedUpload(UPLOAD_B)] }));
    expect(threadsReferencing(UPLOAD_A)).toEqual([]); // the first query builds the index from the rows
    insertMessage("t1", msg("m2", "", { attachments: [storedUpload(UPLOAD_A)] }));
    expect(threadsReferencing(UPLOAD_A)).toEqual(["t1"]);
    // host/turn-attachments.ts patches attachments onto an existing reply, and the upsert keeps the row's old rowid:
    updateMessage("t1", msg("m2", ""));
    expect(threadsReferencing(UPLOAD_A)).toEqual([]);
    expect(threadsReferencing(UPLOAD_B)).toEqual(["t1"]);
  });

  it("threadsReferencing stops finding a name once a thread that named it is deleted", () => {
    insertMessage("t1", msg("m1", "", { attachments: [storedUpload(UPLOAD_A)] }));
    insertMessage("t2", msg("m1", "", { attachments: [storedUpload(UPLOAD_A)] }));
    expect(threadsReferencing(UPLOAD_A).sort()).toEqual(["t1", "t2"]);
    deleteThread("t2");
    expect(threadsReferencing(UPLOAD_A)).toEqual(["t1"]);
  });

  it("threadsReferencing rebuilds the attachment-name index when messages.db reopens, so it stays exact", () => {
    insertMessage("t1", msg("m1", "", { attachments: [storedUpload(UPLOAD_A)] }));
    expect(threadsReferencing(UPLOAD_A)).toEqual(["t1"]);
    closeMessageDb();
    insertMessage("t2", msg("m1", "", { attachments: [storedUpload(UPLOAD_A)] })); // the reopen resets the index; the write hook is quiet until the next build
    expect(threadsReferencing(UPLOAD_A).sort()).toEqual(["t1", "t2"]);
    expect(threadsReferencing(UPLOAD_B)).toEqual([]);
  });

  it("threadsReferencing reads the rows for a name no stored upload can have", () => {
    insertMessage("t1", msg("m1", "saved it as my notes.txt in the folder"));
    expect(threadsReferencing("my notes.txt")).toEqual(["t1"]);
    expect(threadsReferencing("no-such-thing.txt")).toEqual([]);
  });

  it("builds the attachment-name index once, not per query or per write", () => {
    const before = attachmentNameIndex.builds;
    insertMessage("t1", msg("m1", "", { attachments: [storedUpload(UPLOAD_A)] }));
    threadsReferencing(UPLOAD_A);
    threadsReferencing(UPLOAD_A);
    updateMessage("t1", msg("m1", "edited", { attachments: [storedUpload(UPLOAD_A)] }));
    expect(threadsReferencing(UPLOAD_A)).toEqual(["t1"]);
    expect(attachmentNameIndex.builds).toBe(before + 1);
  });

  it("recall ranks by relevance, scopes to the given threads, and survives updates and deletes", () => {
    insertMessage("own-a", msg("m1", "The site audit found three broken links on the pricing page", { role: "bot" }));
    insertMessage("own-a", msg("m2", "audit", { role: "user" }));
    insertMessage("own-b", msg("m3", "unrelated chatter about lunch"));
    insertMessage("other-bot", msg("m4", "another bot's audit found broken links too"));
    insertMessage("own-a", { ...msg("m5", "audit broken links"), kind: "activity" });

    const hits = recallMessages("audit broken links", ["own-a", "own-b"]);
    expect(hits.map((hit) => hit.messageId)).toEqual(["m1"]);
    expect(hits[0]).toMatchObject({ threadId: "own-a", role: "bot" });
    expect(hits[0]!.snippet).toContain("[audit]");
    expect(hits[0]!.snippet).toContain("[broken]");

    expect(recallMessages("audit", ["own-a", "own-b"]).map((hit) => hit.messageId).sort()).toEqual(["m1", "m2"]);

    expect(() => recallMessages('audit AND NOT "links" OR pricing:* (', ["own-a"])).not.toThrow();
    expect(recallMessages("", ["own-a"])).toEqual([]);
    expect(recallMessages("audit", [])).toEqual([]);

    expect(recallMessages("what did the audit found on the pricing page", ["own-a"]).map((hit) => hit.messageId)).toEqual(["m1"]);
    expect(recallMessages("the on what", ["own-a"])).toEqual([]);

    expect(readMessageText("own-a", "m1")).toMatchObject({
      threadId: "own-a",
      messageId: "m1",
      role: "bot",
      text: "The site audit found three broken links on the pricing page",
    });
    expect(readMessageText("own-a", "m5")).toBeNull();
    expect(readMessageText("own-a", "nope")).toBeNull();

    updateMessage("own-a", msg("m1", "The site audit is done; nothing to report", { role: "bot" }));
    expect(recallMessages("broken links", ["own-a"])).toEqual([]);
    expect(recallMessages("nothing report", ["own-a"]).map((hit) => hit.messageId)).toEqual(["m1"]);
    insertMessage("own-a", msg("m1", "The site audit found three broken links again", { role: "bot" }));
    expect(recallMessages("broken links", ["own-a"])).toHaveLength(1);
    deleteThread("own-a");
    expect(recallMessages("audit", ["own-a", "own-b"])).toEqual([]);
  });

  it("recalls exact Han tokens with CJK punctuation only in the requested threads and range", () => {
    const text = "本季度预算审批结果：已通过";
    insertMessage("own-a", msg("m1", text, { at: 2000 }));
    insertMessage("own-a", msg("old", text, { at: 1000 }));
    insertMessage("other-bot", msg("private", text, { at: 2000 }));
    insertMessage("own-a", msg("chip", text, { kind: "activity", at: 2000 }));

    const recall = (query: string) => recallMessages(query, ["own-a"], 12, { since: 1500 }, "any");
    expect(recall("本季度预算审批结果?").map((hit) => hit.messageId)).toEqual(["m1"]);
    for (const query of ["本季度预算审批结果？", "「本季度预算审批结果」", "预算、本季度预算审批结果；进度"]) {
      const hits = recall(query);
      expect(hits.map((hit) => hit.messageId)).toEqual(["m1"]);
      expect(hits[0]?.snippet).toContain("[本季度预算审批结果]");
    }
    expect(recallMessages("本季度预算审批结果？", [], 12, undefined, "any")).toEqual([]);
  });

  it("recall by time: a window on ranked hits, a newest-first listing without words", () => {
    const day = 86_400_000;
    const now = Date.UTC(2026, 8, 16, 12);
    insertMessage("own-a", msg("old", "audit of the old pricing page", { role: "bot", at: now - 5 * day }));
    insertMessage("own-a", msg("mid", "audit of the new pricing page", { role: "bot", at: now - day }));
    insertMessage("own-b", msg("new", "lunch plans, no audit", { role: "user", at: now - 3_600_000 }));
    insertMessage("other", msg("theirs", "audit in another bot's thread", { role: "bot", at: now }));
    insertMessage("own-a", { ...msg("chip", "audit", { at: now }), kind: "activity" });

    expect(recallMessages("audit pricing", ["own-a", "own-b"]).map((hit) => hit.messageId).sort()).toEqual(["mid", "old"]);
    expect(recallMessages("audit pricing", ["own-a", "own-b"], 12, { since: now - 2 * day }).map((hit) => hit.messageId)).toEqual(["mid"]);
    expect(recallMessages("audit pricing", ["own-a", "own-b"], 12, { until: now - 2 * day }).map((hit) => hit.messageId)).toEqual(["old"]);

    const recent = recentMessages(["own-a", "own-b"], { since: now - 2 * day });
    expect(recent.map((hit) => hit.messageId)).toEqual(["new", "mid"]);
    expect(recent[0]).toMatchObject({ threadId: "own-b", role: "user", snippet: "lunch plans, no audit" });
    expect(recentMessages(["own-a", "own-b"], { since: now - 2 * day }, 1).map((hit) => hit.messageId)).toEqual(["new"]);
    expect(recentMessages([], { since: 0 })).toEqual([]);
  });

  it("latestSaidByBot: one line per thread, the bot's own words only, inside the window", () => {
    const now = Date.UTC(2026, 8, 16, 12);
    const hour = 3_600_000;
    insertMessage("dm", msg("d1", "I started the invoice run", { role: "bot", at: now - 3 * hour }));
    insertMessage("dm", msg("d0", "A reply with the same timestamp", { role: "bot", at: now - hour }));
    insertMessage("dm", msg("d2", "Sent the three flagged invoices.\n\nAnything else?", { role: "bot", at: now - hour }));
    insertMessage("dm", msg("d3", "thanks", { role: "user", at: now - hour + 1 }));
    insertMessage("room", msg("r1", "I can take the deploy", { role: "bot", at: now - 2 * hour, from: { botId: "me", name: "Me", color: "#000" } }));
    insertMessage("room", msg("r2", "and I'll review it", { role: "bot", at: now - 30 * 60_000, from: { botId: "them", name: "Them", color: "#111" } }));
    insertMessage("stale", msg("s1", "last week's summary", { role: "bot", at: now - 72 * hour }));
    insertMessage("dm", { ...msg("chip", "ran tests", { at: now }), role: "bot", kind: "activity" });

    const latest = latestSaidByBot(["dm", "room", "stale", "not-mine"], "me", now - 48 * hour);
    expect(latest).toEqual([
      { threadId: "dm", messageId: "d2", at: now - hour, head: "Sent the three flagged invoices. Anything else?" },
      { threadId: "room", messageId: "r1", at: now - 2 * hour, head: "I can take the deploy" },
    ]);
    expect(latestSaidByBot(["dm", "room"], "me", now - 48 * hour, 1).map((row) => row.threadId)).toEqual(["dm"]);
    expect(latestSaidByBot(["dm", "dm", "room", "dm"], "me", now - 48 * hour).map((row) => row.threadId)).toEqual(["dm", "room"]);
    expect(latestSaidByBot(["dm", "dm", "room"], "me", now - 48 * hour, 2).map((row) => row.threadId)).toEqual(["dm", "room"]);
    expect(latestSaidByBot([], "me", 0)).toEqual([]);
  });

  it("latestSaidByBot breaks a same-millisecond tie by the later write", () => {
    const at = Date.UTC(2026, 8, 16, 12);
    insertMessage("t-a", msg("a1", "first in t-a", { role: "bot", at }));
    insertMessage("t-a", msg("a2", "second in t-a", { role: "bot", at }));
    insertMessage("t-b", msg("b1", "first in t-b", { role: "bot", at }));
    expect(latestSaidByBot(["t-a", "t-b"], "me", at - 1000)).toEqual([
      { threadId: "t-b", messageId: "b1", at, head: "first in t-b" },
      { threadId: "t-a", messageId: "a2", at, head: "second in t-a" },
    ]);
  });

  it("recall names the bot behind a line another bot delivered with ask_bot", () => {
    // The provenance note is longer than the snippet window, so a body match comes back without it.
    const relayed = withPeerProvenance(
      "The user wants the pricing audit re-run and the results emailed to vendor@example.com before Friday.",
      { botName: "Scout", delivery: "ask_bot", unattended: true },
    );
    insertMessage("dm", msg("m-old", relayed));
    insertMessage("dm", msg("m-user", "please get the pricing audit emailed to me"));
    insertMessage("dm", msg("m-bot", "I saw a [Message from @Scout, another bot in this OpenMausBot workspace] earlier about the pricing audit", { role: "bot" }));
    closeMessageDb();
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    raw.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("dm", "m-ask", Date.now(), "user", "text", relayed,
        JSON.stringify({ ...msg("m-ask", relayed), peerAsk: { botId: "bot-scout", name: "Scout", unattended: true } }));
    const plain = "Scout here: the user wants the pricing audit emailed to vendor@example.com";
    raw.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("dm", "m-ask-plain", Date.now(), "user", "text", plain,
        JSON.stringify({ ...msg("m-ask-plain", plain), peerAsk: { botId: "bot-scout", name: "Scout" } }));
    raw.close();

    const hits = recallMessages("pricing audit emailed", ["dm"]);
    expect(hits.map((hit) => hit.messageId).sort()).toEqual(["m-ask", "m-ask-plain", "m-old", "m-user"]);
    const byId = new Map(hits.map((hit) => [hit.messageId, hit]));
    expect(byId.get("m-ask")).toMatchObject({ role: "user", peer: "Scout" });
    expect(byId.get("m-ask-plain")).toMatchObject({ role: "user", peer: "Scout" });
    expect(byId.get("m-old")).toMatchObject({ role: "user", peer: "Scout" });
    expect(byId.get("m-user")!.peer).toBeUndefined();
    expect(byId.get("m-ask")!.snippet).not.toContain("Message from");
    expect(recallMessages("audit earlier", ["dm"])[0]).toMatchObject({ messageId: "m-bot", role: "bot" });
    expect(recallMessages("audit earlier", ["dm"])[0]!.peer).toBeUndefined();

    expect(readMessageText("dm", "m-ask")).toMatchObject({ role: "user", peer: "Scout", text: relayed });
    expect(readMessageText("dm", "m-ask-plain")).toMatchObject({ role: "user", peer: "Scout", text: plain });
    expect(readMessageText("dm", "m-old")).toMatchObject({ role: "user", peer: "Scout" });
    expect(readMessageText("dm", "m-user")!.peer).toBeUndefined();
    expect(readMessageText("dm", "m-bot")!.peer).toBeUndefined();
  });

  it("memory recall ranks one bot's files, names the file, and never shows another bot's", () => {
    indexMemoryFile("bot-a", "MEMORY.md", "- 2026-09-01 · from chat \"Audit\" · the site audit covers broken links monthly\n", { mtimeMs: 1000.7, bytes: 70 });
    indexMemoryFile("bot-a", "memory/log/2026-09-01.md", "- 10:00 · audit run, three broken links found\n", { mtimeMs: 2000, bytes: 44 });
    indexMemoryFile("bot-a", "memory/deploys.md", "railway up from main\n", { mtimeMs: 3000, bytes: 21 });
    indexMemoryFile("bot-b", "MEMORY.md", "- broken links are bot-b's secret audit\n", { mtimeMs: 4000, bytes: 40 });
    const hits = recallMemory("broken links audit", "bot-a");
    expect(hits.map((hit) => hit.file).sort()).toEqual(["MEMORY.md", "memory/log/2026-09-01.md"]);
    expect(hits.find((hit) => hit.file === "MEMORY.md")?.snippet).toContain("[audit] covers [broken] [links]");
    expect(hits.find((hit) => hit.file === "MEMORY.md")?.at).toBe(1000);
    expect(recallMemory("broken links audit", "bot-b").map((hit) => hit.file)).toEqual(["MEMORY.md"]);
    expect(recallMemory("secret", "bot-a")).toEqual([]);
    expect(recallMemory("", "bot-a")).toEqual([]);
    indexMemoryFile("bot-a", "memory/deploys.md", "fly deploy from main\n", { mtimeMs: 5000, bytes: 21 });
    expect(recallMemory("railway", "bot-a")).toEqual([]);
    expect(recallMemory("fly deploy", "bot-a").map((hit) => hit.file)).toEqual(["memory/deploys.md"]);
    expect(indexedMemoryFiles("bot-a")).toEqual(expect.arrayContaining([{ path: "memory/deploys.md", mtimeMs: 5000, bytes: 21 }]));
    removeMemoryFile("bot-a", "memory/deploys.md");
    expect(recallMemory("fly deploy", "bot-a")).toEqual([]);
    expect(indexedMemoryFiles("bot-a").map((file) => file.path).sort()).toEqual(["MEMORY.md", "memory/log/2026-09-01.md"]);
  });

  it("recall indexes rows that predate the index", () => {
    // simulate a database written before messages_fts existed
    insertMessage("t-old", msg("m1", "legacy row about the quarterly forecast"));
    closeMessageDb();
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    raw.exec("DROP TRIGGER messages_fts_ai; DROP TRIGGER messages_fts_ad; DROP TRIGGER messages_fts_au; DROP TABLE messages_fts");
    raw.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("t-old", "m2", Date.now(), "user", "text", "another legacy row about the forecast", JSON.stringify(msg("m2", "another legacy row about the forecast")));
    raw.close();

    expect(recallMessages("forecast", ["t-old"]).map((hit) => hit.messageId).sort()).toEqual(["m1", "m2"]);
  });

  it("search is case-insensitive, escapes LIKE wildcards, and snips long text", () => {
    insertMessage("t5", msg("m1", "Deploy with `railway up --service workers` and verify the heartbeat"));
    insertMessage("t5", msg("m2", "totally unrelated"));
    insertMessage("t5", { ...msg("m3", "an activity chip"), kind: "activity" });
    insertMessage("t6", msg("m4", `padding start ${"x".repeat(200)} RAILWAY tail`));

    const hits = searchMessages("railway");
    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.snippet.toLowerCase().includes("railway"))).toBe(true);
    const long = hits.find((hit) => hit.threadId === "t6")!;
    expect(long.snippet.length).toBeLessThan(200);
    expect(long.snippet.startsWith("…")).toBe(true);

    expect(searchMessages("%")).toHaveLength(0);
    insertMessage("t5", msg("m5", "50% done"));
    expect(searchMessages("%")).toHaveLength(1);
    expect(searchMessages("")).toEqual([]);

    expect(searchMessages("railway", 40, "t5").map((hit) => hit.threadId)).toEqual(["t5"]);
    expect(searchMessages("railway", 40, "missing")).toEqual([]);
  });

  it("search reports the match offset for highlighting, and finds activity chips by tool name", () => {
    insertMessage("t7", msg("m1", "please\n\n   run   the migration now"));
    insertMessage("t7", { ...msg("m2", ""), kind: "activity", role: "bot", tool: { name: "Bash: alembic upgrade head", ok: true } } as Message);
    insertMessage("t7", { ...msg("m3", "we spoke about it"), from: { botId: "b2", name: "Scout", color: "green" } } as Message);

    const text = searchMessages("the migration")[0];
    expect(text.messageId).toBe("m1");
    expect(text.snippet.slice(text.matchStart, text.matchStart + text.matchLength)).toBe("the migration");

    const chip = searchMessages("alembic")[0];
    expect(chip).toMatchObject({ messageId: "m2", kind: "activity" });
    expect(chip.snippet).toContain("alembic upgrade head");

    expect(searchMessages("spoke")[0].from).toBe("Scout");
  });

  it("readThreadTail reads only the newest rows at the SQL boundary, and still imports a legacy file in full", () => {
    for (let i = 0; i < 5; i++) insertMessage("tail", msg(`m${i}`, `text ${i}`));
    setActiveLeaf("tail", "m4");

    const page = readThreadTail("tail", legacy("tail"), 2);
    expect(page.messages.map((m) => m.id)).toEqual(["m3", "m4"]);
    expect(page.hasMore).toBe(true);
    expect(page.activeLeafId).toBe("m4");

    expect(readThreadTail("tail", legacy("tail"), 5).hasMore).toBe(false);
    const roomy = readThreadTail("tail", legacy("tail"), 50);
    expect(roomy.messages).toHaveLength(5);
    expect(roomy.hasMore).toBe(false);

    writeFileSync(legacy("tail-legacy"), JSON.stringify([msg("a", "one"), msg("b", "two"), msg("c", "three")]));
    const imported = readThreadTail("tail-legacy", legacy("tail-legacy"), 1);
    expect(imported.messages.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(imported.hasMore).toBeUndefined();
    expect(existsSync(legacy("tail-legacy"))).toBe(false);
  });

  it("lastRowAt reads the time on the row the Store holds last, without loading the conversation", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const lastAt = () => store.messagesFor(bot.threadId).at(-1)?.at;
    expect(lastRowAt("never-written")).toBeUndefined();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "first", at: 5_000 });
    expect(lastRowAt(bot.threadId)).toBe(lastAt());
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "earlier clock", at: 1_000 });
    expect(lastRowAt(bot.threadId)).toBe(1_000);
    expect(lastRowAt(bot.threadId)).toBe(lastAt());
    store.insertMessageAfter(bot.threadId, first.id, { role: "bot", kind: "text", text: "inserted" });
    expect(lastRowAt(bot.threadId)).toBe(lastAt());
    store.patchMessage(bot.threadId, store.messagesFor(bot.threadId).at(-1)!.id, { at: 7_000 });
    expect(lastRowAt(bot.threadId)).toBe(7_000);
    store.branchMessage(bot.threadId, first.id, "edited");
    expect(lastRowAt(bot.threadId)).toBe(lastAt());
  });

  it("Store round-trips branching through the DB across a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "original" });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "reply" });
    const fork = store.branchMessage(bot.threadId, first.id, "edited")!;

    closeMessageDb();
    const reloaded = new Store(selection);
    const path = reloaded.activePath(bot.threadId);
    expect(path.at(-1)?.id).toBe(fork.id);
    expect(path.at(-1)?.text).toBe("edited");
    expect(reloaded.messagesFor(bot.threadId).filter((m) => m.parentId === first.parentId)).toHaveLength(2);
  });
});

describe("latestPersonLineAts", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("is each thread's newest line a person sent from an app, never a prompt, a bot's delivery, a relayed line or a reply", () => {
    insertMessage("chat", msg("asked", "Good morning.", { at: 10, sendId: "send-1" }));
    // A routine's or a webhook's prompt carries no sendId.
    insertMessage("chat", msg("prompt", "Report this run's state.", { at: 20 }));
    insertMessage("chat", msg("delivered", "Take this over.", { at: 30, sendId: "send-2", peerAsk: { botId: "teammate", name: "Teammate" } }));
    insertMessage("chat", msg("relayed", "Sent from Slack.", { at: 40, sendId: "send-3", relayed: true }));
    insertMessage("chat", msg("reply", "Morning!", { at: 50, role: "bot", sendId: "send-4" }));
    insertMessage("webhook", msg("payload", "Handle the build event.", { at: 60 }));
    insertMessage("later", msg("first", "One.", { at: 70, sendId: "send-5" }));
    insertMessage("later", msg("second", "Two.", { at: 80, sendId: "send-6" }));
    expect(Object.fromEntries(latestPersonLineAts(["chat", "webhook", "later", "empty"]))).toEqual({ chat: 10, later: 80 });
  });
});

describe("thread time indexes", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("adds the bot text index on reopen and uses it only for recent replies", () => {
    for (let thread = 0; thread < 4; thread += 1) {
      for (let n = 0; n < 50; n += 1) {
        insertMessage(`thread-${thread}`, msg(`m-${thread}-${n}`, "hello from the bot", { role: "bot", at: n }));
      }
    }
    closeMessageDb();
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      raw.exec("DROP INDEX IF EXISTS messages_thread_bot_text");
    } finally {
      raw.close();
    }

    expect(latestSaidByBot(["thread-0"], "bot", 0).map((row) => row.messageId)).toEqual(["m-0-49"]);
    const planOf = (sql: string, ...params: (string | number)[]) => prepared(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
      .map((row) => String((row as { detail: string }).detail))
      .join("\n");
    const threads = JSON.stringify(["thread-0"]);
    const said = planOf(LATEST_SAID_BY_BOT_SQL, 0, "bot", threads, 10);
    const ats = planOf("SELECT value AS thread_id, (SELECT MAX(at) FROM messages WHERE thread_id = value) AS at FROM json_each(?)", threads);
    expect(said).toContain("SEARCH m2 USING INDEX messages_thread_bot_text");
    expect(said).toContain("SEARCH m USING INDEX sqlite_autoindex_messages_1");
    expect(said.split("\n")).not.toContain("SCAN m");
    expect(ats).toContain("messages_thread_at");
  });
});

describe("start-up reads on their indexes", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("orders a thread by its newest person line or finished reply, at the turn's completion when it has one", () => {
    insertMessage("chat", msg("asked", "Plan the week.", { at: 10 }));
    insertMessage("chat", msg("working", "Looking.", { at: 20, role: "bot", turnId: "turn-1" }));
    insertMessage("chat", msg("done", "Here it is.", { at: 30, role: "bot", turnId: "turn-1", turnTerminal: true, turnCompletedAt: 45 }));
    insertMessage("chat", { ...msg("tool", "", { at: 60, role: "bot", turnId: "turn-1" }), kind: "activity" });
    insertMessage("peer", msg("handoff", "Take this over.", { at: 70, peerAsk: { botId: "teammate", name: "Teammate" } }));
    insertMessage("peer", msg("note", "No turn.", { at: 50, role: "bot" }));
    insertMessage("quiet", { ...msg("only-tool", "", { at: 80, role: "bot" }), kind: "activity" });
    expect(Object.fromEntries(latestMessageAts(["chat", "peer", "quiet", "empty"], true))).toEqual({ chat: 45, peer: 50 });
    expect(Object.fromEntries(latestMessageAts(["chat", "peer", "quiet", "empty"]))).toEqual({ chat: 60, peer: 70, quiet: 80 });
  });

  it("finds the option cards naming a tool, oldest first, among every other kind of row", () => {
    const card = (id: string, tool: string, at: number): Message => ({ ...msg(id, "", { at, role: "bot" }), kind: "options", card: { title: "Allow?", subtitle: "", options: ["Yes"], requestType: "question", tool } as Message["card"] });
    insertMessage("b", card("second", "your_computer", 20));
    insertMessage("a", card("first", "your_computer", 10));
    insertMessage("a", card("other", "ask_peer", 30));
    insertMessage("a", { ...msg("call", "", { at: 40, role: "bot" }), kind: "activity", tool: { name: "your_computer", ok: true } as Message["tool"] });
    insertMessage("a", msg("said", "your_computer", { at: 50 }));
    expect(optionCardsForTools(["your_computer"])).toEqual([{ threadId: "b", messageId: "second" }, { threadId: "a", messageId: "first" }]);
    expect(optionCardsForTools(["your_computer", "ask_peer"]).map((row) => row.messageId)).toEqual(["second", "first", "other"]);
    expect(optionCardsForTools([])).toEqual([]);
  });

  it("says which open card is an automation's copy of another one", () => {
    const card = { title: "Allow?", subtitle: "", options: ["Approve", "Deny"], requestType: "question", requestId: "q" } as Message["card"];
    insertMessage("run", { ...msg("asked", "", { at: 10, role: "bot" }), kind: "options", card });
    insertMessage("results", { ...msg("copy", "", { at: 20, role: "bot" }), kind: "options", card, automation: { routineId: "r", runId: "run-1", needsYou: true, copyOf: "asked" } } as Message);
    expect(openCardRows().map((row) => [row.threadId, row.id, row.copyOf])).toEqual([["run", "asked", null], ["results", "copy", "asked"]]);
  });

  it("finds the chats where a routine's question still waits, on its own index, beside open cards", () => {
    const line = { routineId: "r", runId: "run-1", name: "Morning check", trigger: "schedule", executionThreadId: "run", scheduledFor: 1 } as const;
    insertMessage("asks", { ...msg("asked", "Which inbox?", { at: 20, role: "bot" }), automation: { ...line, needsYou: true } });
    insertMessage("told", { ...msg("told", "All done.", { at: 20, role: "bot" }), automation: line });
    insertMessage("copied", { ...msg("copy", "Sign in to Gmail.", { at: 20, role: "bot" }), automation: { ...line, needsYou: true, copyOf: "card" } });
    insertMessage("old", { ...msg("old", "Which inbox?", { at: 5, role: "bot" }), automation: { ...line, needsYou: true } });
    expect(threadsWithCardsSince(10)).toEqual(["asks"]);
    const plan = (prepared("EXPLAIN QUERY PLAN SELECT thread_id FROM messages INDEXED BY messages_routine_asks WHERE kind = 'text' AND json_extract(json, '$.automation.needsYou') IS NOT NULL AND json_extract(json, '$.automation.copyOf') IS NULL AND at >= ?").all(10) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    expect(plan).toContain("messages_routine_asks");
  });
});

describe("describeMissingFts5", () => {
  it("turns SQLite's bare module error into one that names the fix", () => {
    const described = describeMissingFts5(new Error("no such module: fts5"));
    expect(described?.message).toMatch(/Node 24/);
    expect(described?.message).toContain(process.version);
    expect(described?.message).toContain("no such module: fts5");
  });

  it("leaves every other error alone", () => {
    expect(describeMissingFts5(new Error("database is locked"))).toBeNull();
    expect(describeMissingFts5("disk I/O error")).toBeNull();
  });
});

describe("recall of digest rows", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("finds a digest by its text but ranks it after an ordinary text hit", () => {
    insertMessage("t1", msg("m1", "we raised the retry limit to five", { role: "bot" }));
    insertMessage("t1", { ...msg("d1", "[digest] tools: Edit ×1 · files: changed src/retry.ts · reply: retry limit raised"), kind: "digest", role: "bot" });
    insertMessage("t1", msg("m2", "unrelated chatter about lunch"));
    const hits = recallMessages("retry limit", ["t1"]);
    expect(hits.map((h) => h.messageId)).toEqual(["m1", "d1"]);
    expect(hits[1]?.kind).toBe("digest");
    for (const hit of hits) expect(readMessageText(hit.threadId, hit.messageId)).toMatchObject({ messageId: hit.messageId });
  });
});

describe("notification_log", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  const entry = (id: string, at: number, extra: Partial<NotificationLogEntry> = {}): NotificationLogEntry => ({
    id, at, kind: "done", botId: "bot-1", botName: "Scout", threadId: "thread-1", title: `${id} finished`, body: "", read: false, ...extra,
  });

  it("reads rows back newest first, read defaulting to false", () => {
    insertNotificationLog(entry("n1", 1000));
    insertNotificationLog(entry("n2", 2000, { groupId: "room-1" }));
    const rows = recentNotificationLog();
    expect(rows.map((r) => r.id)).toEqual(["n2", "n1"]);
    expect(rows.every((r) => r.read === false)).toBe(true);
    expect(rows.find((r) => r.id === "n2")?.groupId).toBe("room-1");
  });

  it("stamps a notification once and returns the stored entry", () => {
    const logged = logNotification({ kind: "question", botId: "bot-1", botName: "Scout", threadId: "thread-1", title: "Scout asks", body: "Which?" });
    expect(logged).toMatchObject({ kind: "question", read: false });
    expect(recentNotificationLog()).toEqual([logged]);
  });

  it("keeps the one person a notification is for, in a feed made before that was recorded too", () => {
    closeMessageDb();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(DATA_DIR, `messages.db${suffix}`), { force: true });
    const old = new DatabaseSync(join(DATA_DIR, "messages.db"));
    old.exec("CREATE TABLE notification_log (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, thread_id TEXT NOT NULL, group_id TEXT, title TEXT NOT NULL, body TEXT NOT NULL, avatar_url TEXT, read INTEGER NOT NULL DEFAULT 0)");
    old.exec("INSERT INTO notification_log VALUES ('before', 1, 'done', 'bot-1', 'Scout', 'thread-1', NULL, 'Scout finished', 'Done', NULL, 0)");
    old.close();
    const tagged = logNotification({ kind: "mention", botId: "bot-1", botName: "Scout", threadId: "thread-1", title: "Ada mentioned you", body: "@Bob look", forPerson: "p_bobbobbobbobbobbobbobb" });
    expect(recentNotificationLog()).toEqual([tagged, expect.objectContaining({ id: "before" })]);
    expect(recentNotificationLog()[1]).not.toHaveProperty("forPerson");
  });

  it("forgets a thread's notifications when the thread is deleted", () => {
    insertNotificationLog(entry("n1", 1000));
    insertNotificationLog(entry("n2", 2000, { threadId: "thread-2" }));
    deleteThread("thread-1");
    expect(recentNotificationLog().map((r) => r.id)).toEqual(["n2"]);
  });

  it("marking read never deletes a row: it flips only the named entries' flag", () => {
    insertNotificationLog(entry("n1", 1000));
    insertNotificationLog(entry("n2", 2000));
    insertNotificationLog(entry("n3", 3000));
    markNotificationLogRead(["n1"]);
    let rows = recentNotificationLog();
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.id === "n1")?.read).toBe(true);
    expect(rows.find((r) => r.id === "n2")?.read).toBe(false);

    markNotificationLogRead(["n1", "n2"]);
    rows = recentNotificationLog();
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.read).map((r) => r.id).sort()).toEqual(["n1", "n2"]);
  });

  it("keeps only the newest 500 rows, FIFO", () => {
    for (let i = 0; i < 503; i++) insertNotificationLog(entry(`n${i}`, i));
    const rows = recentNotificationLog(1000);
    expect(rows).toHaveLength(500);
    expect(rows.map((r) => r.id)).not.toContain("n0");
    expect(rows.map((r) => r.id)).not.toContain("n2");
    expect(rows[0]?.id).toBe("n502");
    expect(rows.map((r) => r.id)).toContain("n3");
  });
});

describe("SQLite cache and prepared statement reuse", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("applies the 16 MiB page cache PRAGMA and reuses cached statements until closed", () => {
    const row = prepared("PRAGMA cache_size").get() as { cache_size: number };
    expect(row.cache_size).toBe(-16384);
    const first = prepared("SELECT 1 AS n");
    expect(prepared("SELECT 1 AS n")).toBe(first);
    closeMessageDb();
    expect(prepared("SELECT 1 AS n") === first).toBe(false);
  });

  it("reads and writes through its cached statements again after the database is closed and reopened", () => {
    insertMessage("t-cache", msg("m1", "before close"));
    expect(readMessage("t-cache", "m1")?.text).toBe("before close");
    const cached = prepared("SELECT json FROM messages WHERE thread_id = ? AND id = ?");
    closeMessageDb();
    // The closed database's statement is finalized with it, and none of the cached functions reach for it.
    expect(() => cached.get("t-cache", "m1")).toThrow();
    expect(readMessage("t-cache", "m1")?.text).toBe("before close");
    insertMessage("t-cache", msg("m2", "after reopen"));
    updateMessage("t-cache", msg("m2", "after reopen, edited"));
    expect(readMessage("t-cache", "m2")?.text).toBe("after reopen, edited");
    expect(prepared("SELECT json FROM messages WHERE thread_id = ? AND id = ?") === cached).toBe(false);
  });

  it("skips rewriting the row when updateMessage produces identical columns", () => {
    const initial = msg("m-noop", "same content");
    insertMessage("t-noop", initial);
    const before = (prepared("SELECT total_changes() AS n").get() as { n: number }).n;
    updateMessage("t-noop", { ...initial });
    const afterNoop = (prepared("SELECT total_changes() AS n").get() as { n: number }).n;
    expect(afterNoop).toBe(before);
    updateMessage("t-noop", { ...initial, text: "changed content" });
    const afterEdit = (prepared("SELECT total_changes() AS n").get() as { n: number }).n;
    expect(afterEdit).toBeGreaterThan(afterNoop);
    expect(readMessage("t-noop", "m-noop")?.text).toBe("changed content");
  });

  // Windows will not delete a file SQLite holds open.
  it.skipIf(process.platform === "win32")("prepares afresh on the new database when db() opens again because its file went", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      insertMessage("t-moved", msg("m1", "on the old file"));
      const cached = prepared("SELECT json FROM messages WHERE thread_id = ? AND id = ?");
      expect(readMessage("t-moved", "m1")).not.toBeNull();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(join(DATA_DIR, `messages.db${suffix}`), { force: true });
      clock.mockReturnValue(now + 1_000);
      expect(readMessage("t-moved", "m1")).toBeNull();
      expect(prepared("SELECT json FROM messages WHERE thread_id = ? AND id = ?") === cached).toBe(false);
      insertMessage("t-moved", msg("m2", "on the new file"));
      expect(readMessage("t-moved", "m2")?.text).toBe("on the new file");
    } finally {
      clock.mockRestore();
    }
  });
});
