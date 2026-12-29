// Warm summaries end to end: the real server, the fake Claude Code. The fake's conversation grows 20k tokens a turn from
// 110k and Claude Code's own compaction (at 162k, as measured on a Team trial) takes FAKE_CLAUDE_COMPACT_MS, standing in for
// the 35-58 s a real one takes on Opus. Warm summaries run at 1/100 of their real delays (OMB_WARM_SUMMARY_TIME_SCALE).
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { readRegistry } from "./testing/registry.ts";

const COMPACT_MS = 4_000;

async function fixture(env: NodeJS.ProcessEnv, test: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup(env);
  try { await test(f); } finally { await f.close(); }
}

async function setup(extra: NodeJS.ProcessEnv) {
  const scratch = mkdtempSync(join(tmpdir(), "omb-warm-summary-e2e-"));
  const prompts = join(scratch, "prompts.jsonl");
  writeFileSync(prompts, "");
  const env = {
    ...process.env, FAKE_CLAUDE_VERSION: "2.1.312", FAKE_CLAUDE_TOOL_CALLS: "[]", FAKE_CLAUDE_PROMPTS: prompts,
    FAKE_CLAUDE_CONTEXT_GROWTH: "110000:20000", FAKE_CLAUDE_CONTEXT_STATE: join(scratch, "context"), FAKE_CLAUDE_AUTOCOMPACT_AT: "162000",
    FAKE_CLAUDE_COMPACT_MS: String(COMPACT_MS), FAKE_CLAUDE_COMPACT_DUMP: join(scratch, "compact.json"), OMB_WARM_SUMMARY_TIME_SCALE: "0.01",
    ...extra,
  };
  const session = await launchVerificationServer(env);
  try {
    const url = session.info.url;
    const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: url } }) as Promise<any>;
    const bot = (await cli("new-bot", "--name", "Warm summary probe")).bot;
    const thread = bot.activeTaskId as string;
    // A 1M-window model, as on the trial: OpenMausBot's own fold would wait for 180k, so Claude Code's comes first.
    await cli("set-model", "--bot", bot.id, "--instance", "claude", "--model", "claude-opus-5-5");
    const task = () => readRegistry(session.info.dataDir).bots
      .find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === thread);
    /** The time from a send to the bot's reply being in the conversation. */
    const send = async (text: string) => {
      const started = performance.now();
      await cli("send", "--bot", bot.id, "--task", thread, "--text", text);
      expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "60")).status).toBe("settled");
      return Math.round(performance.now() - started);
    };
    const messages = async () => (await request(`/api/threads/${thread}/messages?limit=200`, {}, url) as any).messages as any[];
    const lastPrompt = () => readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).at(-1);
    const lastLaunch = () => JSON.parse(readFileSync(session.fixtureDumpPath, "utf8")).argv as string[];
    const compactDump = () => existsSync(env.FAKE_CLAUDE_COMPACT_DUMP) ? JSON.parse(readFileSync(env.FAKE_CLAUDE_COMPACT_DUMP, "utf8")) : null;
    /** Returns once a summary's fork has begun to write it. */
    const summaryBegun = async () => {
      await expect.poll(compactDump, { timeout: 20_000 }).not.toBeNull();
      return compactDump();
    };
    return { session, bot, thread, task, send, messages, lastPrompt, lastLaunch, compactDump, summaryBegun, cli,
      close: async () => { try { await session.close(); } finally { await removeTempDir(scratch); } } };
  } catch (error) {
    await session.close();
    await removeTempDir(scratch);
    throw error;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const words = (prompt: any) => JSON.stringify(prompt);
/** Each run's times to the next reply, kept with the fixtures' other evidence. */
const record = (entry: Record<string, unknown>) => {
  const dir = join(tmpdir(), "openmausbot-verification-evidence");
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "warm-summary-timings.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), compactMs: COMPACT_MS, ...entry })}\n`);
};

it("before: the next turn waits for Claude Code to summarize a conversation past its point", () => fixture({ OMB_WARM_SUMMARY: "0" }, async (f) => {
  for (const text of ["MSG-1 build the landing page", "MSG-2 make the title bold", "MSG-3 and the subtitle"]) await f.send(text);
  // Idle long enough for a summary to have begun, many times over.
  await sleep(2_000);
  const before = await f.send("MSG-4 what changed?");
  record({ case: "before", nextReplyMs: before });
  expect(before).toBeGreaterThanOrEqual(COMPACT_MS);
  expect(f.compactDump()).toBeNull();
}), 120_000);

it("after: the conversation is summarized while idle, so the next turn starts small and fast and keeps the last messages word for word", () => fixture({}, async (f) => {
  for (const text of ["MSG-1 build the landing page", "MSG-2 make the title bold", "MSG-3 and the subtitle"]) await f.send(text);
  const before = f.task().resumeCursors.claude;
  await expect.poll(() => f.task().resumeCursors.claude, { timeout: COMPACT_MS + 20_000 }).not.toBe(before);
  // The summary ran on a fork of the conversation's session, with Claude Code's own /compact.
  const dump = f.compactDump();
  expect(dump.prompt).toMatch(/^\/compact Keep the person's latest requests/);
  expect(dump.argv[dump.argv.indexOf("--resume") + 1]).toBe(before);
  expect(dump.argv).toContain("--fork-session");
  expect(dump.argv).not.toContain("--no-session-persistence");
  const fork = f.task().resumeCursors.claude;
  expect((await f.messages()).some((m) => m.kind === "activity" && /summarized this conversation while it was idle; the latest messages carry on word for word/.test(m.tool?.name))).toBe(true);

  const after = await f.send("MSG-4 what changed?");
  record({ case: "after", nextReplyMs: after });
  expect(after).toBeLessThan(COMPACT_MS - 1_000);
  const launch = f.lastLaunch();
  expect(launch[launch.indexOf("--resume") + 1]).toBe(fork);
  // The person's last two messages and the replies since went word for word; the first went into the summary.
  const prompt = words(f.lastPrompt());
  expect(prompt).toContain("MSG-2 make the title bold");
  expect(prompt).toContain("MSG-3 and the subtitle");
  expect(prompt).toContain("MSG-4 what changed?");
  expect(prompt).not.toContain("MSG-1 build the landing page");
}), 120_000);

it("a message sent while the summary it needs is being written waits for it rather than starting a second one", () => fixture({}, async (f) => {
  for (const text of ["MSG-1 build the landing page", "MSG-2 make the title bold", "MSG-3 and the subtitle"]) await f.send(text);
  await f.summaryBegun();
  const waited = await f.send("MSG-4 what changed?");
  record({ case: "sent during the summary it needs", nextReplyMs: waited });
  // It waited out the rest of the summary (about 4 s), not a whole second compaction on top (8 s or so).
  expect(waited).toBeLessThan(COMPACT_MS + 3_000);
  const launch = f.lastLaunch();
  expect(launch[launch.indexOf("--resume") + 1]).toBe(f.task().resumeCursors.claude);
  expect(f.compactDump()).not.toBeNull();
  expect(words(f.lastPrompt())).toContain("MSG-3 and the subtitle");
  // The person saw why: Claude Code's own compaction line, once, then the summary's.
  const lines = (await f.messages()).filter((m) => m.kind === "activity").map((m) => String(m.tool?.name));
  expect(lines.filter((name) => name === "context compaction started (auto)")).toHaveLength(1);
  expect(lines.findIndex((name) => /while it was idle/.test(name))).toBeGreaterThan(lines.indexOf("context compaction started (auto)"));
}), 120_000);

// Claude Code's own compaction is out of reach in the next two (FAKE_CLAUDE_AUTOCOMPACT_AT), so the only compaction line is the wait's.
it("a summary that fails while a turn waits for it lets the turn run on its own session", () => fixture({
  FAKE_CLAUDE_AUTOCOMPACT_AT: "900000",
  FAKE_CLAUDE_COMPACT_RESULT: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 529 overloaded" }),
}, async (f) => {
  for (const text of ["MSG-1 build the landing page", "MSG-2 make the title bold", "MSG-3 and the subtitle"]) await f.send(text);
  const session = f.task().resumeCursors.claude;
  await f.summaryBegun();
  const waited = await f.send("MSG-4 what changed?");
  record({ case: "sent during a summary that failed", nextReplyMs: waited });
  expect(waited).toBeLessThan(COMPACT_MS + 3_000);
  expect(f.task().resumeCursors.claude).toBe(session);
  expect(words(f.lastPrompt())).toContain("MSG-4 what changed?");
  const all = await f.messages();
  expect(all.filter((m) => m.kind === "activity" && m.tool?.name === "context compaction started (auto)")).toHaveLength(1);
  expect(all.some((m) => m.kind === "activity" && /while it was idle/.test(m.tool?.name ?? ""))).toBe(false);
  expect(all.findLast((m) => m.role === "bot" && m.kind === "text")?.at).toBeGreaterThan(all.findLast((m) => m.role === "user")!.at);
}), 120_000);

it("Stop ends a turn that waits for a summary, and the next message is answered", () => fixture({ FAKE_CLAUDE_AUTOCOMPACT_AT: "900000" }, async (f) => {
  for (const text of ["MSG-1 build the landing page", "MSG-2 make the title bold", "MSG-3 and the subtitle"]) await f.send(text);
  await f.summaryBegun();
  await f.cli("send", "--bot", f.bot.id, "--task", f.thread, "--text", "MSG-4 what changed?");
  // The line a turn puts in the chat as it begins to wait.
  await expect.poll(async () => (await f.messages()).some((m) => m.kind === "activity" && m.tool?.name === "context compaction started (auto)"), { timeout: 20_000 }).toBe(true);
  const stopped = performance.now();
  await f.cli("interrupt", "--bot", f.bot.id, "--task", f.thread);
  expect((await f.cli("wait", "--bot", f.bot.id, "--task", f.thread, "--timeout", "30")).status).toBe("settled");
  // Well before the summary (about 4 s) would have finished.
  expect(performance.now() - stopped).toBeLessThan(COMPACT_MS - 1_000);
  expect(words(f.lastPrompt())).not.toContain("MSG-4 what changed?");
  const next = await f.send("MSG-5 carry on");
  expect(next).toBeLessThan(COMPACT_MS + 3_000);
  expect(words(f.lastPrompt())).toContain("MSG-5 carry on");
}), 120_000);

it("a message sent during a summary the turn did not need is never held up by it", () => fixture({ FAKE_CLAUDE_CONTEXT_GROWTH: "100000:9000" }, async (f) => {
  for (const text of ["MSG-1 build the landing page", "MSG-2 make the title bold", "MSG-3 and the subtitle"]) await f.send(text);
  const session = f.task().resumeCursors.claude;
  // 1/100 of 3 minutes: the summary starts after 1.8 s and runs for 4 s.
  const fork = await f.summaryBegun();
  const overtook = await f.send("MSG-4 what changed?");
  record({ case: "sent during a summary it did not need", nextReplyMs: overtook });
  // Held up, it would have waited out the rest of the summary (about 4 s).
  expect(overtook).toBeLessThan(3_000);
  // The abandoned fork never replaced the session the turn ran on: its process is gone and its end is logged, so nothing
  // of it is still to come. The summary after MSG-4's own turn is still being written.
  await expect.poll(() => alive(fork.pid), { timeout: COMPACT_MS + 20_000 }).toBe(false);
  await expect.poll(() => readFileSync(f.session.info.logPath, "utf8"), { timeout: 20_000 }).toContain(`warm summary ${f.thread}: abandoned`);
  expect(f.task().resumeCursors.claude).toBe(session);
  expect((await f.messages()).some((m) => m.kind === "activity" && /while it was idle/.test(m.tool?.name ?? ""))).toBe(false);
}), 120_000);
