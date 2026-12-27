// Paged conversation lists on a real server, as its owner: the snapshot's first page, the list routes, and the
// "thread.deleted" frame (docs/design/threads-in-sqlite.md, section 13, "Lists and paging").
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const DAY = 24 * 60 * 60 * 1000;
/** Old conversations: more than the first page's 25 settled, so some fall behind it. */
const OLD = 60;

describe("paged conversation lists", () => {
  let home = "";
  let base = "";
  let output = "";
  let child: ChildProcess | null = null;
  let plain: SseRecorder;
  let paging: SseRecorder;
  let fenceBot = "";
  let fences = 0;
  let botId = "";

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  const snapshot = async (query = "") => ((await api("GET", `/api/bots?messages=0${query}`)).body.bots as any[]).find((bot) => bot.id === botId);
  const titled = (bot: any, title: string): string => bot.tasks.find((task: any) => task.title === title)?.threadId;
  const idsOf = (tasks: any[]) => tasks.map((task) => task.threadId as string);

  /** Every page of one list, with what the server said the total was on the first page. */
  async function walk(query: string, between?: (page: number) => Promise<void>): Promise<{ ids: string[]; total: number }> {
    const ids: string[] = [];
    let before = "", total = -1;
    for (let page = 0; page < 200; page++) {
      const result = await api("GET", `/api/bots/${botId}/threads?${query}${before ? `&before=${encodeURIComponent(before)}` : ""}`);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      if (page === 0) total = result.body.total;
      ids.push(...idsOf(result.body.threads));
      if (!result.body.hasMore) return { ids, total };
      before = result.body.nextBefore;
      await between?.(page);
    }
    throw new Error("the walk did not end");
  }

  /** Frames arrive in order: once both streams show a later frame for another bot, everything `act` sent has arrived. */
  async function framesDuring(act: () => Promise<unknown>): Promise<{ plain: any[]; paging: any[] }> {
    const from = { plain: plain.frames.length, paging: paging.frames.length };
    await act();
    const name = `Fence ${++fences}`;
    expect((await api("PATCH", `/api/bots/${fenceBot}`, { name })).status).toBe(200);
    const fence = (frame: any) => frame.kind === "bot" && frame.bot?.id === fenceBot && frame.bot.name === name;
    await Promise.all([plain.until(fence), paging.until(fence)]);
    return { plain: plain.frames.slice(from.plain), paging: paging.frames.slice(from.paging) };
  }
  const deletions = (frames: any[]) => frames.filter((frame) => frame.kind === "thread.deleted").map((frame) => ({ botId: frame.botId, threadIds: frame.threadIds }));

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-thread-pages-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    // One deliberately unknown driver: no engine CLI runs, nothing answers.
    writeFileSync(join(data, "config.json"), JSON.stringify({ features: { browser: false }, instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: ROOT,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
        HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    proc.stdout!.on("data", (chunk) => { output += chunk; });
    proc.stderr!.on("data", (chunk) => { output += chunk; });
    for (let deadline = Date.now() + 30_000; ;) {
      if (proc.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
      try { if ((await fetch(base + "/api/health")).ok) break; } catch {}
      if (Date.now() > deadline) throw new Error(`server never came up:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    fenceBot = (await api("POST", "/api/bots", { name: "Fence" })).body.bot.id;

    // A bot with one fresh conversation and sixty old ones, three of them pinned; its selected one is old.
    const source = (await api("POST", "/api/bots", { name: "Paged Source" })).body.bot;
    const backup = (await api("POST", "/api/teams/export", { format: "backup", name: "Fixture" })).body;
    const bot = backup.bots.find((candidate: { name: string }) => candidate.name === source.name);
    const now = Date.now();
    const conversation = (key: string, title: string, createdAt: number, extra: Record<string, unknown> = {}) => ({
      key, title, createdAt, ...extra, activeLeafId: `${key}-m`, messages: [{ id: `${key}-m`, role: "user", text: `hello from ${key}`, at: createdAt, parentId: null }],
    });
    bot.tasks = [
      conversation("fresh", "Fresh planning", now - 60_000),
      // Ties on purpose: every fifth pair shares a time, so only the thread id orders them.
      ...Array.from({ length: OLD }, (_, i) => conversation(`old-${i}`, `Old invoices ${String(i).padStart(2, "0")}`, now - 30 * DAY - Math.floor(i / 2) * 3_600_000, i % 20 === 3 ? { pinned: true } : {})),
    ];
    bot.activeTask = "old-55";
    const imported = await api("POST", "/api/teams/import", { ...backup, bots: [{ ...bot, name: "Paged" }], groups: [], routines: [] });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    botId = imported.body.bots[0].id;
    expect((await api("DELETE", `/api/bots/${source.id}`)).status).toBe(200);

    plain = await openSse(`${base}/api/events`);
    paging = await openSse(`${base}/api/events?threads=page`);
    await Promise.all([plain.until((frame) => frame.kind === "hello"), paging.until((frame) => frame.kind === "hello")]);
  }, 60_000);

  afterAll(async () => {
    plain?.close();
    paging?.close();
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (home) await removeTempDir(home);
  });

  it("a client that does not ask gets every conversation and no counts", async () => {
    const whole = await snapshot();
    expect(whole.tasks).toHaveLength(OLD + 1);
    expect(whole).not.toHaveProperty("threadCounts");
  });

  it("the first page carries the open ones, every pinned one, the selected one, an unread one and the newest 25 settled", async () => {
    const whole = await snapshot();
    const old55 = titled(whole, "Old invoices 55");
    const pinned = [3, 23, 43].map((i) => titled(whole, `Old invoices ${String(i).padStart(2, "0")}`));
    const first = await snapshot("&threads=page");
    expect(first.threadId, "the selected conversation is an old one").toBe(old55);
    expect(idsOf(first.tasks)).toContain(old55);
    expect(idsOf(first.tasks)).toContain(first.mainThreadId);
    // Sixty old ones: three pinned are open, fifty-seven settled.
    expect(first.threadCounts).toMatchObject({ open: 4, settled: 57, archived: 0, runs: 0 });

    // Marked unread, then left for a new conversation: old, settled, no longer selected, and still sent.
    expect((await api("PATCH", `/api/bots/${botId}`, { unread: true })).status).toBe(200);
    expect((await api("POST", `/api/bots/${botId}/tasks`, { title: "Now selected" })).status).toBe(201);
    const page = await snapshot("&threads=page");
    const sent = new Set(idsOf(page.tasks));
    expect(page.threadId).not.toBe(old55);
    expect(page.tasks.find((task: any) => task.threadId === old55)?.unread, "the old conversation is unread").toBe(true);
    for (const [what, id] of [["fresh", titled(whole, "Fresh planning")], ["selected", page.threadId], ["main", page.mainThreadId], ...pinned.map((id) => ["pinned", id])] as const) {
      expect(sent.has(id), what).toBe(true);
    }
    expect(page.threadCounts).toMatchObject({ open: 5, settled: 57, archived: 0, runs: 0 });
    expect(page.threadCounts.settledMore).toBe(OLD + 2 - page.tasks.length);
    expect(page.tasks.length).toBeLessThan(OLD);
    // Each conversation it carries is the snapshot's own, field for field.
    const byId = new Map((await snapshot()).tasks.map((task: any) => [task.threadId, task]));
    for (const task of page.tasks) expect(task).toEqual(byId.get(task.threadId));
    // The newest 25 settled, by the list's own order, and the unread one beyond them.
    const settled = (await api("GET", `/api/bots/${botId}/threads?state=settled&limit=200`)).body.threads as any[];
    for (const task of settled.slice(0, 25)) expect(sent.has(task.threadId), task.title).toBe(true);
    const beyond = settled.slice(25).filter((task) => sent.has(task.threadId)).map((task) => task.threadId);
    expect(beyond.every((id) => id === old55 || id === page.mainThreadId), "nothing else settled is sent past the newest 25").toBe(true);
    expect(page.mainThreadId, "the unread one is sent for being unread, not for being the main chat").not.toBe(old55);
    expect(settled.findIndex((task) => task.threadId === old55)).toBeGreaterThanOrEqual(25);
    expect(beyond).toContain(old55);
  });

  it("the three lists together are the snapshot, each conversation once, pinned first", async () => {
    const whole = await snapshot();
    const lists = await Promise.all(["state=open&limit=3", "state=settled&limit=7", "state=archived"].map((query) => walk(query)));
    const all = lists.flatMap((list) => list.ids);
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual(idsOf(whole.tasks).sort());
    expect(lists.map((list) => list.total)).toEqual([5, 57, 0]);
    const titles = new Map<string, any>(whole.tasks.map((task: any) => [task.threadId, task]));
    expect(lists[0]!.ids.slice(0, 3).every((id) => titles.get(id).pinned === true)).toBe(true);
    expect(lists[0]!.ids.slice(3).map((id) => titles.get(id).title)).toEqual(["Now selected", "Fresh planning"]);
    // Newest first; a tie is ordered by thread id.
    const settled = lists[1]!.ids.map((id) => titles.get(id));
    for (let i = 1; i < settled.length; i++) {
      const [a, b] = [settled[i - 1], settled[i]];
      expect(a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.threadId < b.threadId), `${a.title} before ${b.title}`).toBe(true);
    }
  });

  it("a conversation made and one deleted between two pages neither repeats nor hides another", async () => {
    const before = (await walk("state=settled&limit=200")).ids;
    let made = "", removed = "";
    const walked = await walk("state=settled&limit=10", async (page) => {
      if (page === 0) made = (await api("POST", `/api/bots/${botId}/tasks`, { title: "Made between pages", select: false })).body.task.threadId;
      if (page === 1) {
        removed = before[5]!;
        expect((await api("DELETE", `/api/bots/${botId}/tasks/${removed}`)).status).toBe(200);
      }
    });
    expect(made && removed).toBeTruthy();
    expect(new Set(walked.ids).size).toBe(walked.ids.length);
    expect(walked.ids).toEqual(before);
    expect((await walk("state=settled&limit=10")).ids).toEqual(before.filter((id) => id !== removed));
    expect((await walk("state=open&limit=2")).ids).toContain(made);
  });

  it("search, the unread total and a fetch by id say what the snapshot says", async () => {
    const whole = await snapshot();
    const found = await walk("q=INVOICES&limit=9");
    expect(found.ids.sort()).toEqual(idsOf(whole.tasks.filter((task: any) => task.title.includes("invoices"))).sort());
    expect(found.total).toBe(found.ids.length);
    expect((await walk("q=hello")).ids, "message text is not searched").toEqual([]);
    const unread = (await api("GET", `/api/bots/${botId}/threads/unread`)).body;
    expect(unread.threadIds.sort()).toEqual(idsOf(whole.tasks.filter((task: any) => task.unread && !task.routineRunId && task.archivedAt === undefined)).sort());
    expect(unread.threadIds).toEqual([titled(whole, "Old invoices 55")]);
    expect(unread.total).toBe(1);
    expect(whole.unread).toBe(true);
    const one = await api("GET", `/api/bots/${botId}/threads/${unread.threadIds[0]}`);
    expect(one.status).toBe(200);
    expect(one.body.thread).toEqual(whole.tasks.find((task: any) => task.threadId === unread.threadIds[0]));
  });

  it("a conversation made ahead and never used is in no list, and its removal is told to nobody", async () => {
    const made = await api("POST", `/api/bots/${botId}/tasks`, { select: false, prepare: true, sendId: randomUUID() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const prepared = made.body.prepared as string;
    expect(prepared, "this server makes conversations ahead").toBeTruthy();
    expect(idsOf((await snapshot()).tasks)).not.toContain(prepared);
    expect(idsOf((await snapshot("&threads=page")).tasks)).not.toContain(prepared);
    expect((await walk("state=open&limit=200")).ids).not.toContain(prepared);
    expect((await api("GET", `/api/bots/${botId}/threads/${prepared}`)).status).toBe(404);
    const frames = await framesDuring(async () => {
      expect((await api("DELETE", `/api/bots/${botId}/prepared-tasks/${prepared}`)).body).toEqual({ discarded: true });
    });
    expect(deletions(frames.paging)).toEqual([]);
    expect(deletions(frames.plain)).toEqual([]);
    expect((await api("GET", `/api/bots/${botId}/threads/${prepared}`)).status, "not said to be deleted: nobody saw it").toBe(404);
  });

  it("a delete tells only the stream that pages, whichever route removed it, and the fetch by id then says deleted", async () => {
    const settled = (await walk("state=settled&limit=200")).ids;
    const [one, two, three] = settled.slice(-3) as [string, string, string];
    const single = await framesDuring(() => api("DELETE", `/api/bots/${botId}/tasks/${one}`));
    expect(deletions(single.paging)).toEqual([{ botId, threadIds: [one] }]);
    expect(deletions(single.plain)).toEqual([]);
    expect(single.plain.some((frame) => frame.kind === "bot" && frame.bot?.id === botId), "the whole bot frame still goes to everyone").toBe(true);
    expect(single.paging.some((frame) => frame.kind === "bot" && frame.bot?.id === botId)).toBe(true);

    const bulk = await framesDuring(async () => {
      const result = await api("POST", `/api/bots/${botId}/tasks/delete`, { threadIds: [two, three] });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    });
    expect(deletions(bulk.paging), "one frame for the whole delete").toHaveLength(1);
    expect(deletions(bulk.paging)[0]!.botId).toBe(botId);
    expect([...deletions(bulk.paging)[0]!.threadIds].sort()).toEqual([two, three].sort());
    expect(deletions(bulk.plain)).toEqual([]);

    const gone = await api("GET", `/api/bots/${botId}/threads/${one}`);
    expect(gone.status).toBe(410);
    expect(gone.body).toMatchObject({ status: "deleted", threadId: one });
    expect(typeof gone.body.deletedAt).toBe("number");
    expect((await api("GET", `/api/bots/${fenceBot}/threads/${one}`)).status, "only under the bot it was a conversation of").toBe(404);
    expect((await api("GET", `/api/bots/${botId}/threads/${randomUUID()}`)).status, "one that never was is unknown").toBe(404);
    expect((await walk("state=settled&limit=200")).ids).toEqual(settled.slice(0, -3));
  });

  it("deleting a whole bot sends bot.deleted and no thread.deleted", async () => {
    const doomed = (await api("POST", "/api/bots", { name: "Doomed" })).body.bot;
    const frames = await framesDuring(() => api("DELETE", `/api/bots/${doomed.id}`));
    expect(frames.paging.some((frame) => frame.kind === "bot.deleted" && frame.botId === doomed.id)).toBe(true);
    expect(deletions(frames.paging)).toEqual([]);
  });

  it("refuses a cursor, a state or a page size it cannot read", async () => {
    for (const query of ["state=deleted", "limit=0", "limit=abc", "before=abc", "before=1700000000000,4"]) {
      expect((await api("GET", `/api/bots/${botId}/threads?${query}`)).status, query).toBe(400);
    }
    const capped = await api("GET", `/api/bots/${botId}/threads?state=settled&limit=99999`);
    expect(capped.status).toBe(200);
    expect((await api("GET", "/api/bots/nope/threads")).status).toBe(404);
  });
});
