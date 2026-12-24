// POSIX only: the fake engine is a shebang script.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = workerPort(19300, 10_000);
const BASE = `http://127.0.0.1:${PORT}`;
const CAPABILITY_KEY = "prepared-threads-fixture-capability";
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("a blank chat's conversation made ahead of its first message", () => {
  let child: ChildProcess | null = null;
  let home: string;
  let stderr = "";

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const getBot = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === id);
  const listed = async (botId: string): Promise<string[]> => (await getBot(botId)).tasks.map((t: any) => t.threadId);
  const start = async () => {
    stderr = "";
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(PORT), OMB_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  const stop = async () => { if (child) await waitForExit(child, { signal: "SIGTERM" }); child = null; };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-prepared-"));
    mkdirSync(join(home, ".openmausbot"), { recursive: true });
    writeFileSync(join(home, ".openmausbot", "config.json"), JSON.stringify({
      instances: { claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" } } },
    }));
    await start();
  }, 30_000);

  afterAll(async () => {
    await stop();
    await removeTempDir(home);
  });

  it("is kept out of the list until the blank chat sends, then opens as the new conversation", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot, key1 = randomUUID();
    const before = await listed(bot.id);
    const made = await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key1, select: false, prepare: true });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const threadId = made.body.prepared;
    expect(typeof threadId).toBe("string");
    expect(await listed(bot.id)).toEqual(before);
    expect((await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key1, select: false, prepare: true })).body).toEqual({ prepared: threadId });

    const landed = await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key1 });
    expect(landed.status).toBe(200);
    expect(landed.body.bot.threadId).toBe(threadId);
    expect(await listed(bot.id)).toContain(threadId);
  });

  it("is never sent into from another folder: that send gets a fresh conversation there, and the one made ahead goes", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot, key = randomUUID();
    const folder = (await api("POST", `/api/bots/${bot.id}/projects`, { name: "Launch" })).body.project;
    const ahead = (await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key, select: false, prepare: true })).body.prepared;
    expect(typeof ahead).toBe("string");

    const sent = await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key, projectId: folder.id });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.task.threadId).not.toBe(ahead);
    expect(sent.body.task.projectId).toBe(folder.id);
    expect(sent.body.bot.threadId).toBe(sent.body.task.threadId);
    expect(await listed(bot.id)).toContain(sent.body.task.threadId);
    expect((await api("POST", `/api/bots/${bot.id}/tasks/${ahead}?messages=0`)).status).toBe(404);
    // A retry of the same send lands in the conversation it made, not another.
    expect((await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key, projectId: folder.id })).body.task.threadId).toBe(sent.body.task.threadId);
  });

  it("made ahead in a folder is still sent into from that folder", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot, key = randomUUID();
    const folder = (await api("POST", `/api/bots/${bot.id}/projects`, { name: "Launch" })).body.project;
    const ahead = (await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key, select: false, prepare: true, projectId: folder.id })).body.prepared;
    const sent = await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key, projectId: folder.id });
    expect(sent.status).toBe(200);
    expect(sent.body.task.threadId).toBe(ahead);
  });

  it("is not in the bot's own list_threads, and the bot cannot post into it", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const ahead = (await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: randomUUID(), select: false, prepare: true })).body.prepared;
    const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
      method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, kind: "agents" }),
    });
    expect(minted.status).toBe(201);
    const headers = { authorization: `Bearer ${((await minted.json()) as { token: string }).token}`, "content-type": "application/json" };
    const threads = await fetch(`${BASE}/api/internal/threads`, { headers });
    const listedByBot = (await threads.json()) as { threads: Array<{ threadId: string }> };
    expect(threads.status, JSON.stringify(listedByBot)).toBe(200);
    expect(listedByBot.threads.map((row) => row.threadId)).toContain(bot.threadId);
    expect(listedByBot.threads.map((row) => row.threadId)).not.toContain(ahead);
    const posted = await fetch(`${BASE}/api/internal/post-to-thread`, { method: "POST", headers,
      body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, toThreadId: ahead, message: "hello" }) });
    expect(posted.status).toBe(404);
  });

  it("is removed when the blank chat closes unused, and refuses a prepare without a key", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot, key2 = randomUUID();
    expect((await api("POST", `/api/bots/${bot.id}/tasks`, { select: false, prepare: true })).status).toBe(400);
    const threadId = (await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key2, select: false, prepare: true })).body.prepared;
    expect((await api("DELETE", `/api/bots/${bot.id}/prepared-tasks/${threadId}`)).body).toEqual({ discarded: true });
    expect((await api("DELETE", `/api/bots/${bot.id}/prepared-tasks/${threadId}`)).body).toEqual({ discarded: false });
    const switched = await api("POST", `/api/bots/${bot.id}/tasks/${threadId}?messages=0`);
    expect(switched.status).toBe(404);
  });

  it("is removed at the next start when the app closed while it waited", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot, key3 = randomUUID();
    const threadId = (await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key3, select: false, prepare: true })).body.prepared;
    await stop();
    await start();
    expect(await listed(bot.id)).not.toContain(threadId);
    expect((await api("POST", `/api/bots/${bot.id}/tasks/${threadId}?messages=0`)).status).toBe(404);
  }, 60_000);
});
