// Turns are held open by a gated fake CLI so the slot arithmetic is observable rather than raced.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const TEST_CAPABILITY_KEY = "thread-aware-bots-fixture-capability";

let child: ChildProcess;
let home = "";
let gates = "";
let base = "";
let stderr = "";

const api = async (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

/** A gate written before the turn starts lets it finish at once. Depth-1 turns (no thread id in their MCP config) share the "peer" gate. */
const release = (threadId: string) => writeFileSync(join(gates, `${threadId}.gate`), "finish");
const dumpOf = (threadId: string): { argv?: string[]; systemPrompt?: string; mcpConfig?: any } | undefined => {
  try {
    return JSON.parse(readFileSync(join(gates, `${threadId}.json`), "utf8"));
  } catch {
    return undefined;
  }
};
const promptsOf = (threadId: string): any[] => {
  try {
    return readFileSync(join(gates, `${threadId}.prompts.jsonl`), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
};
const liveToken = async (threadId: string): Promise<Record<string, string>> => {
  await expect.poll(() => dumpOf(threadId)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 15_000 }).toBeTruthy();
  return { authorization: `Bearer ${dumpOf(threadId)!.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN}` };
};
/** A wake on that thread cannot start while this turn runs, so the token stays valid while the test holds the gate. */
const heldTurn = async (bot: { id: string; threadId: string }, text: string): Promise<Record<string, string>> => {
  // idle first: an earlier turn still finishing must find its gate
  await expect.poll(async () => Boolean((await botState(bot.id))?.busy), { timeout: 15_000 }).toBe(false);
  rmSync(join(gates, `${bot.threadId}.gate`), { force: true });
  rmSync(join(gates, `${bot.threadId}.json`), { force: true });
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
  expect(sent.status).toBe(202);
  expect(sent.body.queued).toBeUndefined();
  return liveToken(bot.threadId);
};
const proxyCall = async (threadId: string, name: string, args: Record<string, unknown>) => {
  await liveToken(threadId);
  const server = dumpOf(threadId)!.mcpConfig.mcpServers.agents;
  const proxy = spawn(server.command, server.args, { cwd: ROOT, env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: proxy.stdout });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<any>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Mounted proxy ${name} timed out`)), 15_000);
      lines.on("line", line => {
        try {
          const response = JSON.parse(line);
          if (response.error) { reject(new Error(JSON.stringify(response.error))); return; }
          if (response.id === 1) {
            proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
            proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }) + "\n");
          }
          if (response.id === 2) resolve(response.result);
        } catch { reject(new Error("Mounted proxy returned malformed JSON")); }
      });
      proxy.once("error", reject);
      proxy.once("exit", (code, signal) => reject(new Error(`Mounted proxy exited before replying: ${signal ?? code}`)));
      proxy.stdin.on("error", reject);
      proxy.stderr.resume();
      proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "thread-fixture", version: "1" } } }) + "\n");
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    proxy.stdin.destroy();
    await waitForExit(proxy, { signal: "SIGTERM" });
  }
};
const mintedToken = async (botId: string, threadId: string, depth = 0): Promise<Record<string, string>> => {
  const minted = await api(
    "POST",
    "/api/testing/internal-capability",
    { botId, threadId, kind: "agents", depth },
    { "x-openmausbot-test-capability": TEST_CAPABILITY_KEY },
  );
  expect(minted.status).toBe(201);
  return { authorization: `Bearer ${minted.body.token}` };
};

const bots = async () => (await api("GET", "/api/bots?messages=0")).body.bots as any[];
const botState = async (botId: string) => (await bots()).find((bot) => bot.id === botId);
const taskOf = async (botId: string, threadId: string) => (await botState(botId))?.tasks.find((task: any) => task.threadId === threadId);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const handoffs = (): any[] => readHandoffs(join(home, ".openmausbot"));
const coordinated = async (headers: Record<string, string>, botId: string, message: string) => {
  const response = await api("POST", "/api/internal/coordinate-bots", { botIds: [botId], message }, headers);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.receipts).toHaveLength(1);
  return handoffs().find(node => node.id === response.body.receipts[0].requestId);
};

const createBot = async (name: string, instanceId: string, model = "claude-sonnet-5") => {
  const created = (await api("POST", "/api/bots", {})).body.bot;
  const patched = await api("PATCH", `/api/bots/${created.id}`, { name, notifications: true, modelSelection: { instanceId, model } });
  expect(patched.status).toBe(200);
  return patched.body.bot;
};

const cleanup = async (botIds: string[]) => {
  for (const botId of botIds) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
  for (const botId of botIds) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
};

const partialOffer = () => join(home, "partial-acp.json");
/** What the partial-catalog engine offers from now on, and whether it exits when asked about its second model. */
const offerPartial = (offer: { levels: string[]; exits?: true }) => writeFileSync(partialOffer(), JSON.stringify(offer));

beforeAll(async () => {
  chmodSync(FAKE_CLAUDE, 0o755);
  chmodSync(FAKE_ACP, 0o755);
  home = mkdtempSync(join(tmpdir(), "omb-thread-aware-"));
  gates = join(home, "gates");
  const data = join(home, ".openmausbot");
  mkdirSync(data, { recursive: true });
  mkdirSync(gates, { recursive: true });
  // Every turn holds until its gate exists and dumps argv/env/prompt under its key: a [[gate:NAME]] marker, else the agents thread id (depth 0), else "peer".
  const gated = join(home, "gated-claude.mjs");
  writeFileSync(gated, [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { PassThrough } from "node:stream";',
    'const at = process.argv.indexOf("--mcp-config");',
    "let thread = null;",
    "if (at >= 0) {",
    "  try {",
    '    const servers = JSON.parse(readFileSync(process.argv[at + 1], "utf8")).mcpServers ?? {};',
    "    for (const server of Object.values(servers)) thread ??= server?.env?.OMB_THREAD_ID ?? null;",
    "  } catch {}",
    "}",
    "const relay = new PassThrough();",
    "const real = process.stdin;",
    'Object.defineProperty(process, "stdin", { value: relay, configurable: true });',
    'let held = "";',
    'real.on("data", (chunk) => {',
    "  held += chunk;",
    "  let nl;",
    '  while ((nl = held.indexOf("\\n")) !== -1) {',
    "    const line = held.slice(0, nl + 1);",
    "    held = held.slice(nl + 1);",
    "    if (line.includes('\"type\":\"user\"')) {",
    '      const withoutInstructions = line.replace(/<system-reminder>[\\s\\S]*?<\\/system-reminder>/g, "");',
    "      const marker = /\\[\\[gate:([\\w-]+)\\]\\]/.exec(withoutInstructions);",
    '      const key = marker?.[1] ?? thread ?? "peer";',
    `      process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(${JSON.stringify(gates)}, key + ".gate");`,
    `      process.env.FAKE_CLAUDE_DUMP = join(${JSON.stringify(gates)}, key + ".json");`,
    `      process.env.FAKE_CLAUDE_PROMPTS = join(${JSON.stringify(gates)}, key + ".prompts.jsonl");`,
    "    }",
    "    relay.write(line);",
    "  }",
    "});",
    'real.on("end", () => relay.end());',
    'process.env.FAKE_CLAUDE_MODE = "slow";',
    `await import(${JSON.stringify(pathToFileURL(FAKE_CLAUDE).href)});`,
  ].join("\n"), { mode: 0o700 });
  const partial = join(home, "partial-acp.mjs");
  offerPartial({ levels: ["low"] });
  writeFileSync(partial, [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    `const offer = JSON.parse(readFileSync(${JSON.stringify(partialOffer())}, "utf8"));`,
    'process.env.FAKE_ACP_MODELS = "first,second";',
    'process.env.FAKE_ACP_VARIANTS = JSON.stringify({ second: { id: "thinking", currentValue: "low", options: offer.levels.map((value) => ({ value, name: value })) } });',
    'if (offer.exits) process.env.FAKE_ACP_EXIT_ON_MODEL = "second";',
    `await import(${JSON.stringify(pathToFileURL(FAKE_ACP).href)});`,
  ].join("\n"), { mode: 0o700 });
  writeFileSync(join(data, "config.json"), JSON.stringify({
    // These tests compare whole conversations; a setup card refreshing after a rename would change under them.
    features: { smartSetupChoices: false },
    threads: { maxConcurrentPerBot: 2 },
    instances: {
      gated: {
        driver: "claudeAgent",
        displayName: "Gated fixture",
        config: { cli: gated },
      },
      plain: {
        driver: "customAcp",
        displayName: "Plain fixture",
        config: { cli: FAKE_ACP, fullAuto: true },
      },
      curious: {
        driver: "customAcp",
        displayName: "Curious fixture",
        environment: { FAKE_ACP_MODELS: "fake-model", FAKE_ACP_MODE: "question" },
        config: { cli: FAKE_ACP, fullAuto: true },
      },
      reasoning: {
        driver: "customAcp",
        displayName: "Reasoning fixture",
        environment: { FAKE_ACP_MODELS: "fake-reasoning-model,silent-model", FAKE_ACP_VARIANTS: JSON.stringify({ "fake-reasoning-model": {
          id: "thinking", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
        } }), FAKE_ACP_DUMP: join(home, "reasoning-acp.json") },
        config: { cli: FAKE_ACP, fullAuto: true },
      },
      partial: {
        driver: "customAcp",
        displayName: "Partial catalog fixture",
        config: { cli: partial, fullAuto: true },
      },
      vibe: {
        driver: "mistralVibeAgent",
        environment: {
          MISTRAL_API_KEY: "fixture-key", FAKE_ACP_MODELS: "mistral-medium-3.5",
          FAKE_ACP_VARIANTS: JSON.stringify({ "mistral-medium-3.5": {
            id: "thinking", currentValue: "low", options: [{ value: "low" }, { value: "high" }],
          } }),
          FAKE_ACP_DUMP: join(home, "vibe-acp.json"),
        },
        config: { cli: FAKE_ACP, fullAuto: true },
      },
      lapsed: {
        driver: "kimiAgent",
        displayName: "Lapsed fixture",
        config: { cli: FAKE_ACP, fullAuto: true },
      },
    },
  }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(port + 1),
      OMB_TEST_INTERNAL_CAPABILITY_KEY: TEST_CAPABILITY_KEY,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));

  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) break;
    } catch {
    }
    if (Date.now() >= deadline) throw new Error(`server never became healthy: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, 45_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

describe("start_thread on yourself", () => {
  it("opens a quiet thread that runs like a person's message, or waits its turn", async () => {
    const pm = await createBot("Pam", "gated");
    try {
      expect((await api("POST", `/api/bots/${pm.id}/messages`, { text: "Plan the QA round." })).status).toBe(202);
      const token = await liveToken(pm.threadId);
      const folder = (await api("POST", `/api/bots/${pm.id}/projects`, { name: "QA" })).body.project;

      const first = await api("POST", "/api/internal/threads", { title: "QA: PR #1", message: "Review the login fix." }, token);
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ title: "QA: PR #1", botId: pm.id, self: true, state: "running", limit: 2 });
      const second = await api("POST", "/api/internal/threads", { title: "QA: PR #2", message: "Review the signup fix.", folder: "qa" }, token);
      expect(second.status).toBe(201);
      expect(second.body).toMatchObject({ state: "queued", position: 1 });
      const third = await api("POST", "/api/internal/threads", { title: "QA: PR #3", message: "Review the reset fix." }, token);
      expect(third.body).toMatchObject({ state: "queued", position: 2 });

      const state = await botState(pm.id);
      expect(state.threadId).toBe(pm.threadId);
      const opened = state.tasks.find((task: any) => task.threadId === first.body.threadId);
      expect(opened).toMatchObject({ title: "QA: PR #1", openedBy: { botId: pm.id, name: "Pam" }, busy: true });
      expect(opened.openedBy.delegationId).toBeUndefined();
      expect(opened.resumeCursors).toBeUndefined();
      expect(await taskOf(pm.id, second.body.threadId)).toMatchObject({ projectId: folder.id, busy: false });

      const chip = (await messages(pm.threadId)).find((message) => message.threadRef?.threadId === first.body.threadId);
      expect(chip).toMatchObject({ kind: "activity", tool: { name: "Opened thread #QA: PR #1", ok: true }, threadRef: { botId: pm.id, title: "QA: PR #1" } });

      const opening = (await messages(first.body.threadId)).find((message) => message.role === "user");
      expect(opening.text).toContain("[Thread you opened yourself from #Plan the QA round.");
      expect(opening.text).toContain("Review the login fix.");
      await liveToken(first.body.threadId);
      const self = dumpOf(first.body.threadId)!.mcpConfig.mcpServers.agents;
      expect(self.env.OMB_THREAD_ID).toBe(first.body.threadId);

      release(first.body.threadId);
      await expect.poll(async () => (await taskOf(pm.id, second.body.threadId))?.busy, { timeout: 15_000 }).toBe(true);
      expect((await taskOf(pm.id, third.body.threadId)).busy).toBe(false);
      release(second.body.threadId);
      await expect.poll(async () => (await taskOf(pm.id, third.body.threadId))?.busy, { timeout: 15_000 }).toBe(true);
      release(third.body.threadId);
      release(pm.threadId);
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);
      expect((await messages(third.body.threadId)).some((message) => message.role === "bot" && message.text?.includes("reply to:"))).toBe(true);
      await heldTurn({ id: pm.id, threadId: first.body.threadId }, "Please start a separate follow-up job.");
      const followUp = await proxyCall(first.body.threadId, "start_thread", { title: "User follow-up", message: "A separately requested check." });
      expect(followUp.isError).not.toBe(true);
      expect((await botState(pm.id)).tasks.some((task: any) => task.title === "User follow-up")).toBe(true);
    } finally {
      await cleanup([pm.id]);
    }
  }, 60_000);

  it("refuses a title that would not fit a row, a folder the bot does not have, and a sixth thread", async () => {
    const bot = await createBot("Quin", "gated");
    try {
      const token = await heldTurn(bot, "Open separate checks.");
      const twoLines = await api("POST", "/api/internal/threads", { title: "two\nlines", message: "x" }, token);
      expect(twoLines.status).toBe(400);
      expect(twoLines.body.error).toContain("fit on one line");
      const long = await api("POST", "/api/internal/threads", { title: "x".repeat(81), message: "x" }, token);
      expect(long.status).toBe(400);
      const untitled = await api("POST", "/api/internal/threads", { title: "  ", message: "x" }, token);
      expect(untitled.status).toBe(400);
      const noFolder = await api("POST", "/api/internal/threads", { title: "Filed", message: "x", folder: "Nowhere" }, token);
      expect(noFolder.status).toBe(400);
      expect(noFolder.body.error).toContain("no folder named \"Nowhere\"");
      expect((await botState(bot.id)).tasks).toHaveLength(1);
      for (let index = 0; index < 5; index++) {
        release(`unused-${index}`);
        const opened = await api("POST", "/api/internal/threads", { title: `Job ${index}`, message: "go" }, token);
        expect(opened.status).toBe(201);
      }
      const sixth = await api("POST", "/api/internal/threads", { title: "Job 5", message: "go" }, token);
      expect(sixth.status).toBe(429);
      expect(sixth.body.error).toContain("already opened 5 threads this turn");
      expect((await botState(bot.id)).tasks).toHaveLength(6);
      for (const task of (await botState(bot.id)).tasks) release(task.threadId);
      await expect.poll(async () => (await botState(bot.id))?.busy, { timeout: 15_000 }).toBe(false);
    } finally {
      await cleanup([bot.id]);
    }
  }, 60_000);

  it("opens the thread on the model the bot picks, refuses one it cannot use, and leaves teammates on their own", async () => {
    const pm = await createBot("Pam", "gated");
    const qa = await createBot("Quinn", "gated");
    const sonnet = { instanceId: "gated", model: "claude-sonnet-5" };
    const opus = { instanceId: "gated", model: "claude-opus-5" };
    try {
      const token = await heldTurn(pm, "Run the deep review on a stronger model.");
      const picked = await api("POST", "/api/internal/threads", { title: "Deep review", message: "go", modelSelection: opus }, token);
      expect(picked.status, JSON.stringify(picked.body)).toBe(201);
      release(picked.body.threadId);
      expect(await taskOf(pm.id, picked.body.threadId)).toMatchObject({ modelSelection: opus });
      expect((await botState(pm.id)).modelSelection).toMatchObject(sonnet);
      const unknown = await api("POST", "/api/internal/threads", { title: "Nowhere", message: "go", modelSelection: { instanceId: "retired", model: "old-model" } }, token);
      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toContain("retired");
      const notOffered = await api("POST", "/api/internal/threads", { title: "Nowhere", message: "go", modelSelection: { instanceId: "gated", model: "no-such-model" } }, token);
      expect(notOffered.status).toBe(400);
      const teammate = await api("POST", "/api/internal/threads", { toBotId: qa.id, title: "Job", message: "go", modelSelection: opus }, token);
      expect(teammate.status).toBe(400);
      expect((await botState(pm.id)).tasks.filter((task: any) => task.title === "Nowhere")).toHaveLength(0);
      release(pm.threadId);
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);
      await heldTurn({ id: pm.id, threadId: picked.body.threadId }, "Open one more on the stronger model.");
      const viaTool = await proxyCall(picked.body.threadId, "start_thread", { title: "Second pass", message: "go", model_selection: opus });
      expect(viaTool.isError, JSON.stringify(viaTool)).not.toBe(true);
      const second = (await botState(pm.id)).tasks.find((task: any) => task.title === "Second pass");
      expect(second).toMatchObject({ modelSelection: opus });
      release(second.threadId);
      release(picked.body.threadId);
    } finally {
      await cleanup([pm.id, qa.id]);
    }
  }, 60_000);

  it("starts on the model of the thread it was opened from, never on a teammate's", async () => {
    const pm = await createBot("Pam", "gated");
    const qa = await createBot("Quinn", "gated");
    const sonnet = { instanceId: "gated", model: "claude-sonnet-5" };
    const opus = { instanceId: "gated", model: "claude-opus-5" };
    try {
      expect((await api("PATCH", `/api/bots/${pm.id}`, { approvalMode: "edits" })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${pm.id}/tasks/${pm.threadId}`, { modelSelection: opus })).status).toBe(200);
      const token = await heldTurn(pm, "Split this into separate jobs.");
      const opened = await api("POST", "/api/internal/threads", { title: "Same model", message: "go" }, token);
      expect(opened.status).toBe(201);
      release(opened.body.threadId);
      expect(await taskOf(pm.id, opened.body.threadId)).toMatchObject({ modelSelection: opus, approvalMode: "edits" });
      expect((await botState(pm.id)).modelSelection).toMatchObject(sonnet);
      const handed = await coordinated(token, qa.id, "Check it.");
      release(handed.threadId);
      expect(await taskOf(qa.id, handed.threadId)).toMatchObject({ modelSelection: sonnet });
      release(pm.threadId);
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);

      const fresh = await api("POST", `/api/bots/${pm.id}/tasks`, { title: "From scratch" });
      expect(fresh.body.task).toMatchObject({ modelSelection: opus, followsBotModel: false, approvalMode: "edits" });
      const retired = { instanceId: "retired", model: "old-model" };
      expect((await api("PATCH", `/api/bots/${pm.id}/tasks/${fresh.body.task.threadId}`,
        { modelSelection: retired, resetApprovalToAsk: true })).status).toBe(200);
      const elsewhere = await api("POST", "/api/internal/threads", { title: "Retired engine", message: "go" },
        await mintedToken(pm.id, fresh.body.task.threadId));
      expect(elsewhere.status).toBe(201);
      expect(await taskOf(pm.id, elsewhere.body.threadId)).toMatchObject({ modelSelection: sonnet, followsBotModel: true, approvalMode: "ask", alwaysAllow: [] });
      expect((await messages(elsewhere.body.threadId)).filter((message) => message.tool?.name?.startsWith("notice: This thread's model (old-model)")))
        .toHaveLength(1);
      expect(await botState(pm.id)).toMatchObject({ modelSelection: sonnet, approvalMode: "edits" });
    } finally {
      await cleanup([pm.id, qa.id]);
    }
  }, 60_000);
});

it("lets a Vibe thread select a live reasoning option before catalog refresh", async () => {
  const bot = await createBot("Vibe reasoning", "vibe", "mistral-medium-3.5");
  const path = `/api/bots/${bot.id}`;
  const modelSelection = { instanceId: "vibe", model: "mistral-medium-3.5", variant: "high" };
  try {
    expect((await api("POST", `${path}/messages`, { text: "Discover thinking options", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(async () => (await botState(bot.id)).busy).toBe(false);
    const picked = await api("PATCH", `${path}/tasks/${bot.threadId}`, { modelSelection });
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    expect((await api("POST", `${path}/messages`, { text: "Use high thinking", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(() => JSON.parse(readFileSync(join(home, "vibe-acp.json.selection.json"), "utf8"))).toMatchObject({ variant: "high" });
    await expect.poll(async () => (await botState(bot.id)).busy).toBe(false);

    const unknown = await api("PATCH", `${path}/tasks/${bot.threadId}`, { modelSelection: { ...modelSelection, variant: "max" } });
    expect(unknown.status).toBe(200);
    expect((await api("POST", `${path}/messages`, { text: "Reject unsupported thinking", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(async () => (await messages(bot.threadId)).some((message) =>
      JSON.stringify(message).includes("does not advertise variant max"))).toBe(true);
    await expect.poll(async () => (await botState(bot.id)).busy).toBe(false);
    expect(JSON.parse(readFileSync(join(home, "vibe-acp.json.selection.json"), "utf8"))).toMatchObject({ variant: "high" });
  } finally {
    await cleanup([bot.id]);
  }
});

it("accepts a live reasoning option after a catalog read that did not reach its model", async () => {
  const refresh = () => api("POST", "/api/instances/partial/refresh-models", {});
  await refresh();
  offerPartial({ levels: ["low", "high"], exits: true });
  await refresh();
  offerPartial({ levels: ["low", "high"] });
  const bot = await createBot("Partial catalog", "partial", "second");
  const path = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
  const picked = { instanceId: "partial", model: "second", variant: "high" };
  try {
    expect((await api("PATCH", path, { modelSelection: picked })).status).toBe(200);
    await refresh();
    const unknown = await api("PATCH", path, { modelSelection: { ...picked, variant: "max" } });
    expect([unknown.status, unknown.body.error]).toEqual([400, 'variant "max" is not offered for model "second"; choose low, high']);
  } finally {
    await cleanup([bot.id]);
  }
}, 60_000);

describe("start_thread on another model, reporting back", () => {
  it("runs the thread on the chosen model and resumes the opener with its result", async () => {
    const pm = await createBot("Pam", "gated");
    const opus = { instanceId: "gated", model: "claude-opus-5" };
    try {
      const token = await heldTurn(pm, "Get a second opinion on the diff.");
      const models = await api("GET", "/api/internal/models", undefined, token);
      expect(models.status).toBe(200);
      expect(models.body.current).toMatchObject({ instanceId: "gated", model: "claude-sonnet-5" });
      expect(models.body.engines.find((row: any) => row.instanceId === "gated").models.map((model: any) => model.id ?? model)).toEqual(expect.arrayContaining(["claude-sonnet-5", "claude-opus-5"]));
      const unknown = await api("POST", "/api/internal/threads",
        { title: "Review", message: "go", modelSelection: { instanceId: "gated", model: "no-such-model" }, reportBack: true }, token);
      expect([unknown.status, unknown.body.error]).toEqual([400, 'model "no-such-model" is not offered by instance "gated"']);
      expect((await botState(pm.id)).tasks).toHaveLength(1);

      const opened = await api("POST", "/api/internal/threads",
        { title: "Review: Opus", message: "Review the diff. [[gate:own-review]]", modelSelection: opus, reportBack: true }, token);
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      expect(opened.body).toMatchObject({ self: true, reportBack: true, title: "Review: Opus" });
      const { threadId, requestId } = opened.body;
      expect(await taskOf(pm.id, threadId)).toMatchObject({ title: "Review: Opus", modelSelection: opus, openedBy: { botId: pm.id, threadId: pm.threadId } });
      expect((await messages(pm.threadId)).find((message) => message.threadRef?.threadId === threadId))
        .toMatchObject({ tool: { name: "Opened thread #Review: Opus", ok: true } });

      release(pm.threadId);
      await expect.poll(() => dumpOf("own-review")?.argv?.join(" "), { timeout: 15_000 }).toContain("claude-opus-5");
      expect(handoffs().find((node) => node.id === requestId)).toMatchObject({ botId: pm.id, threadId, status: "running" });
      release("own-review");
      await expect.poll(() => handoffs().find((node) => node.id === requestId)?.status, { timeout: 15_000 }).toBe("completed");
      await expect.poll(async () => (await messages(pm.threadId)).find((message) => message.roomRequest?.id === requestId && message.roomRequest.phase === "result")
        ?.tool?.name, { timeout: 15_000 }).toBe("#Review: Opus replied");
      expect(promptsOf("own-review")[0].message.content).toContain("Brief from @Pam (you, in #Get a second opinion on the diff.):\nReview the diff.");
      await expect.poll(() => promptsOf("own-review").at(-1)?.message.content ?? "", { timeout: 15_000 })
        .toContain(`[From @Pam (your thread #Review: Opus, on claude-opus-5) (bot) · report on assignment ${requestId}: done`);
      expect((await messages(pm.threadId)).some((message) => message.tool?.name === "Resumed with #Review: Opus results, reviewing")).toBe(true);
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);
      expect((await botState(pm.id)).modelSelection).toMatchObject({ model: "claude-sonnet-5" });
    } finally {
      await cleanup([pm.id]);
    }
  }, 60_000);

  it("refuses a stale saved variant for a caller that requires it, lets it be replaced, and falls back for any other", async () => {
    const pm = await createBot("Stale variant", "gated");
    try {
      const stale = { instanceId: "reasoning", model: "fake-reasoning-model", variant: "max" };
      expect((await api("PATCH", `/api/bots/${pm.id}/tasks/${pm.threadId}`, { modelSelection: stale })).status).toBe(200);
      await api("POST", "/api/instances/reasoning/refresh-models", {});
      const created = await api("POST", `/api/bots/${pm.id}/tasks`, { title: "Must not fall back", requireSavedModel: true });
      expect(created.status, JSON.stringify(created.body)).toBe(400);
      expect(created.body.error).toContain('variant "max" is not offered');
      expect(await botState(pm.id)).toMatchObject({ newThreadModel: stale, tasks: [{ threadId: pm.threadId }] });
      const refusedReplacement = await api("POST", `/api/bots/${pm.id}/tasks`, { requireSavedModel: true, replacementModelSelection: { ...stale, variant: "nope" } });
      expect(refusedReplacement.status, JSON.stringify(refusedReplacement.body)).toBe(400);
      expect(refusedReplacement.body.error).toContain('variant "nope" is not offered');
      const replacementModelSelection = { ...stale, variant: "high" };
      const recovered = await api("POST", `/api/bots/${pm.id}/tasks`, { replacementModelSelection });
      expect(recovered.status, JSON.stringify(recovered.body)).toBe(201);
      expect(recovered.body.task).toMatchObject({ modelSelection: replacementModelSelection, approvalMode: "ask" });
      expect(await botState(pm.id)).toMatchObject({ newThreadModel: stale });
      const fallback = await api("POST", `/api/bots/${pm.id}/tasks`, { title: "Falls back", select: false });
      expect(fallback.status, JSON.stringify(fallback.body)).toBe(201);
      expect(fallback.body.task).toMatchObject({ followsBotModel: true, modelSelection: { instanceId: "gated", model: "claude-sonnet-5" } });
    } finally {
      await cleanup([pm.id]);
    }
  });

  it("lists model variants, rejects an unsupported one, and runs a valid start_thread variant", async () => {
    const pm = await createBot("Pam", "gated");
    try {
      await api("POST", "/api/instances/reasoning/refresh-models", {});
      const token = await heldTurn(pm, "Open a second opinion using high reasoning.");
      const listed = await proxyCall(pm.threadId, "list_models", {});
      const menu = JSON.parse(listed.content[0].text);
      const reasoning = menu.engines.find((row: any) => row.instanceId === "reasoning");
      expect(reasoning.models).toContainEqual({ id: "fake-reasoning-model", variants: ["low", "high"] });
      expect(reasoning.models).toContain("silent-model");

      const unsupported = await api("POST", "/api/internal/threads", { title: "Unsupported variant", message: "go",
        modelSelection: { instanceId: "reasoning", model: "fake-reasoning-model", variant: "max" } }, token);
      expect([unsupported.status, unsupported.body.error]).toEqual([400, 'variant "max" is not offered for model "fake-reasoning-model"; choose low, high']);

      const noVariants = await api("POST", "/api/internal/threads", { title: "No variants", message: "go",
        modelSelection: { instanceId: "reasoning", model: "silent-model", variant: "max" } }, token);
      expect([noVariants.status, noVariants.body.error]).toEqual([400, 'variant "max" is not offered for model "silent-model"; this model has no advertised variants']);

      const opened = await proxyCall(pm.threadId, "start_thread", { title: "High reasoning review", message: "Review with high reasoning.",
        model_selection: { instanceId: "reasoning", model: "fake-reasoning-model", variant: "high" }, report_back: true });
      expect(opened.isError).toBeFalsy();
      const task = (await botState(pm.id)).tasks.find((entry: any) => entry.title === "High reasoning review");
      expect(task).toMatchObject({ modelSelection: { instanceId: "reasoning", model: "fake-reasoning-model", variant: "high" } });
      expect((await botState(pm.id)).modelSelection).toMatchObject({ instanceId: "gated", model: "claude-sonnet-5" });

      release(pm.threadId);
      await expect.poll(() => readFileSync(join(home, "reasoning-acp.json.selection.json"), "utf8"), { timeout: 15_000 })
        .toContain('"variant":"high"');
      expect(JSON.parse(readFileSync(join(home, "reasoning-acp.json.selection.json"), "utf8"))).toMatchObject({
        model: "fake-reasoning-model", variant: "high",
      });
      release(task.threadId);
      await expect.poll(async () => (await botState(pm.id)).tasks.every((entry: any) => !entry.busy)).toBe(true);
    } finally {
      release(pm.threadId);
      await cleanup([pm.id]);
    }
  }, 60_000);

  it("a helper reports back, then closes into the archive; helper without report_back is refused", async () => {
    const pm = await createBot("Pam", "gated");
    try {
      const token = await heldTurn(pm, "Research lenses in the background.");
      const bare = await api("POST", "/api/internal/threads", { title: "Research: lenses", message: "go", helper: true }, token);
      const refusal = "helper works only with report_back true, on yourself, outside folders. Add report_back and leave folder out, or leave helper out.";
      expect([bare.status, bare.body.error]).toEqual([400, refusal]);
      expect((await api("POST", `/api/bots/${pm.id}/projects`, { name: "Lenses" })).status).toBe(201);
      const filed = await api("POST", "/api/internal/threads", { title: "Research: lenses", message: "go", reportBack: true, helper: true, folder: "lenses" }, token);
      expect([filed.status, filed.body.error]).toEqual([400, refusal]);
      expect((await botState(pm.id)).tasks).toHaveLength(1);

      const opened = await api("POST", "/api/internal/threads",
        { title: "Research: lenses", message: "Find three lens options. [[gate:own-helper]]", reportBack: true, helper: true }, token);
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const { threadId, requestId } = opened.body;
      expect(await taskOf(pm.id, threadId)).toMatchObject({ openedBy: { botId: pm.id, threadId: pm.threadId, oneShot: true, helper: true } });

      release(pm.threadId);
      await expect.poll(() => handoffs().find((node) => node.id === requestId)?.status, { timeout: 15_000 }).toBe("running");
      expect((await taskOf(pm.id, threadId)).closedBy).toBeUndefined();
      release("own-helper");
      await expect.poll(() => handoffs().find((node) => node.id === requestId)?.status, { timeout: 15_000 }).toBe("completed");
      await expect.poll(async () => (await messages(pm.threadId)).find((message) => message.roomRequest?.id === requestId && message.roomRequest.phase === "result")
        ?.tool?.name, { timeout: 15_000 }).toBe("#Research: lenses replied");
      await expect.poll(async () => (await taskOf(pm.id, threadId))?.closedBy?.botId, { timeout: 15_000 }).toBe(pm.id);
      const closed = await taskOf(pm.id, threadId);
      expect(closed.archivedAt).toBe(closed.closedBy.at);
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);
    } finally {
      await cleanup([pm.id]);
    }
  }, 60_000);

  it("runs it on another engine, and refuses report_back from a room", async () => {
    const pm = await createBot("Pam", "gated");
    try {
      const token = await heldTurn(pm, "Ask a different engine.");
      const listed = (await api("GET", "/api/internal/models", undefined, token)).body;
      const row = (instanceId: string) => listed.engines.find((engine: any) => engine.instanceId === instanceId);
      expect(row("lapsed")).toEqual({ instanceId: "lapsed", name: "Lapsed fixture", unusable: expect.stringContaining("can't run now: it is signed out"),
        connect: expect.stringContaining("Settings → AI → Providers") });
      const { instances } = (await api("GET", "/api/instances")).body;
      const pick = (instanceId: string) => {
        const engine = instances.find((instance: any) => instance.instanceId === instanceId);
        return { instanceId, model: engine.models.default || engine.models.options[0].id };
      };
      const signedOut = await api("POST", "/api/internal/threads", { title: "Review: Kimi", message: "Review the diff.", modelSelection: pick("lapsed"), reportBack: true }, token);
      // One check behind both: the list's reason is the refusal, word for word.
      expect([signedOut.status, signedOut.body.error]).toEqual([400, row("lapsed").unusable]);
      expect((await botState(pm.id)).tasks).toHaveLength(1);
      const first = row("plain").models[0], selection = { instanceId: "plain", model: first.id ?? first };
      const opened = await api("POST", "/api/internal/threads", { title: "Review: Plain", message: "Review the diff.", modelSelection: selection, reportBack: true }, token);
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      expect(await taskOf(pm.id, opened.body.threadId)).toMatchObject({ modelSelection: selection });
      release(pm.threadId);
      await expect.poll(() => handoffs().find((node) => node.id === opened.body.requestId)?.status, { timeout: 15_000 }).toBe("completed");
      await expect.poll(async () => (await messages(pm.threadId)).some((message) => message.tool?.name === "#Review: Plain replied"), { timeout: 15_000 }).toBe(true);
      expect((await messages(opened.body.threadId)).filter((message) => message.tool?.name?.startsWith("notice: This thread's model"))).toEqual([]);
      expect(await taskOf(pm.id, opened.body.threadId)).toMatchObject({ modelSelection: selection });
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);

      const { group } = (await api("POST", "/api/groups", { name: "Review room", memberIds: [pm.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: pm.id } } })).body;
      const inRoom = await api("POST", "/api/internal/threads", { title: "Review", message: "go", reportBack: true }, await mintedToken(pm.id, group.threadId));
      expect([inRoom.status, inRoom.body.error]).toEqual([400, "report_back works only from your own conversation, not a room. Leave it out; the thread's result then stays in that thread."]);
      expect((await botState(pm.id)).tasks.some((task: any) => task.title === "Review")).toBe(false);
    } finally {
      await cleanup([pm.id]);
    }
  }, 60_000);
  it("lets the opener answer its own thread's question, and that thread carries on with the answer", async () => {
    const pm = await createBot("Pam", "gated");
    try {
      // With no teammates the brief is the end of the prompt, so the echoing engine's reply ends on its question.
      expect((await api("PATCH", `/api/bots/${pm.id}`, { visibility: { people: ["pam-alone@example.test"] } })).status).toBe(200);
      const token = await heldTurn(pm, "Get a second opinion on the wording.");
      const opened = await api("POST", "/api/internal/threads",
        { title: "Review: wording", message: "Check the wording. [[gate:own-ask]]\nNEEDS INPUT: Formal or casual?", reportBack: true }, token);
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const { requestId } = opened.body;
      release("own-ask");
      await expect.poll(() => handoffs().find((node) => node.id === requestId)?.status, { timeout: 15_000 }).toBe("waiting");

      const answered = await api("POST", "/api/internal/coordinate-bots", { botIds: [pm.id], message: "Casual.", answers: requestId }, token);
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body.receipts).toMatchObject([{ outcome: "injected", requestId }]);
      await expect.poll(() => promptsOf("own-ask").at(-1)?.message.content ?? "", { timeout: 15_000 }).toContain("Casual.");
      await expect.poll(() => handoffs().find((node) => node.id === requestId)?.status, { timeout: 15_000 }).toBe("completed");
      expect((await botState(pm.id)).tasks.filter((task: any) => task.title === "Review: wording")).toHaveLength(1);

      const notMine = await api("POST", "/api/internal/coordinate-bots", { botIds: [pm.id], message: "Do it again." }, token);
      expect([notMine.status, notMine.body.error]).toEqual([403, "Choose a teammate, not yourself"]);
      release(pm.threadId);
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);
    } finally {
      await cleanup([pm.id]);
    }
  }, 60_000);

  it("lets the opener steer its own report-back thread while it runs and send it a follow-up after, never another thread of its own", async () => {
    const pm = await createBot("Pam", "gated");
    try {
      const token = await heldTurn(pm, "Get a review of the diff.");
      const opened = await api("POST", "/api/internal/threads", { title: "Review: steer", message: "Review the diff. [[gate:own-steer]]", reportBack: true }, token);
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const { threadId, requestId } = opened.body;
      await expect.poll(() => handoffs().find((node) => node.id === requestId)?.status, { timeout: 15_000 }).toBe("running");
      await expect.poll(() => dumpOf("own-steer"), { timeout: 15_000 }).toBeTruthy();
      const seen = () => JSON.stringify([...promptsOf("own-steer"), ...promptsOf(threadId)]);
      // The opener's turn ends, and the person's next message asks it to steer the thread still running.
      rmSync(join(gates, `${pm.threadId}.json`), { force: true });
      release(pm.threadId);
      await expect.poll(() => handoffs().find((node) => node.threadId === pm.threadId)?.status, { timeout: 15_000 }).toBe("waiting");
      rmSync(join(gates, `${pm.threadId}.gate`), { force: true });
      const nextSent = await api("POST", `/api/bots/${pm.id}/messages`, { text: "Have it check the tests too.", threadId: pm.threadId });
      expect(nextSent.status).toBe(202);
      const later = await liveToken(pm.threadId);

      const steered = await api("POST", "/api/internal/coordinate-bots", { botIds: [pm.id], message: "Also check the tests.", thread: threadId }, later);
      expect(steered.status, JSON.stringify(steered.body)).toBe(200);
      expect(steered.body.receipts).toMatchObject([{ outcome: "injected", threadId, requestId }]);
      expect((await messages(threadId)).find((message) => message.text === "Also check the tests.")).toMatchObject({ role: "user", steered: true, peerAsk: { botId: pm.id } });
      release(threadId);
      release("own-steer");
      await expect.poll(() => handoffs().filter((node) => node.threadId === threadId).every((node) => node.status === "completed"), { timeout: 15_000 }).toBe(true);
      // The running turn itself read the correction mid-turn (the fake CLI echoes steers into its reply), not just the stored thread.
      expect((await messages(threadId)).some((message) => message.role === "bot" && message.text?.includes("steered:") && message.text.includes("Also check the tests."))).toBe(true);

      const followUp = await api("POST", "/api/internal/coordinate-bots", { botIds: [pm.id], message: "One more: check the docs.", thread: threadId }, later);
      expect(followUp.status, JSON.stringify(followUp.body)).toBe(200);
      const [receipt] = followUp.body.receipts;
      expect(receipt).toMatchObject({ threadId });
      await expect.poll(seen, { timeout: 15_000 }).toContain("One more: check the docs.");
      await expect.poll(() => handoffs().find((node) => node.id === receipt.requestId)?.status, { timeout: 15_000 }).toBe("completed");
      expect((await botState(pm.id)).tasks.filter((task: any) => task.title === "Review: steer")).toHaveLength(1);

      const standing = await api("POST", "/api/internal/coordinate-bots", { botIds: [pm.id], message: "Do it again." }, later);
      expect([standing.status, standing.body.error]).toEqual([403, "Choose a teammate, not yourself"]);
      const quiet = await api("POST", "/api/internal/threads", { title: "Quiet job", message: "Tidy up. [[gate:own-quiet]]" }, later);
      expect(quiet.status, JSON.stringify(quiet.body)).toBe(201);
      const notReporting = await api("POST", "/api/internal/coordinate-bots", { botIds: [pm.id], message: "Faster.", thread: quiet.body.threadId }, later);
      expect([notReporting.status, notReporting.body.error]).toEqual([403, "Choose a teammate, not yourself"]);
      // Only the conversation that opened it may steer it, and never through a room.
      const { task: other } = (await api("POST", `/api/bots/${pm.id}/tasks`, { title: "Other chat" })).body;
      const fromOther = await api("POST", "/api/internal/coordinate-bots", { botIds: [pm.id], message: "Faster.", thread: threadId }, await mintedToken(pm.id, other.threadId));
      expect([fromOther.status, fromOther.body.error]).toEqual([403, "Choose a teammate, not yourself"]);
      const { group } = (await api("POST", "/api/groups", { name: "Steer room", memberIds: [pm.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: pm.id } } })).body;
      const viaRoom = await api("POST", "/api/internal/coordinate-bots", { botIds: [pm.id], message: "Faster.", thread: threadId, groupId: group.id }, later);
      expect([viaRoom.status, viaRoom.body.error]).toEqual([403, "Choose a teammate, not yourself"]);
      release("own-quiet");
      release(pm.threadId);
      // The follow-up reports back too: its result lands in the opener's chat and the opener resumes with it.
      await expect.poll(async () => (await messages(pm.threadId)).some((message) => message.roomRequest?.id === receipt.requestId && message.roomRequest.phase === "result"), { timeout: 15_000 }).toBe(true);
      await expect.poll(() => JSON.stringify(promptsOf(pm.threadId)), { timeout: 15_000 }).toContain(`report on assignment ${receipt.requestId}: done`);
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);
    } finally {
      await cleanup([pm.id]);
    }
  }, 60_000);

  it("fails a report-back thread whose model can no longer run when its turn comes, instead of running it on the bot's own model", async () => {
    const pm = await createBot("Pam", "gated");
    try {
      const token = await heldTurn(pm, "Ask a different engine, later.");
      const { task: busy } = (await api("POST", `/api/bots/${pm.id}/tasks`, { title: "Busy" })).body;
      expect((await api("POST", `/api/bots/${pm.id}/messages`, { text: "Keep busy.", threadId: busy.threadId })).status).toBe(202);
      await liveToken(busy.threadId);
      const plain = (await api("GET", "/api/internal/models", undefined, token)).body.engines.find((engine: any) => engine.instanceId === "plain");
      const selection = { instanceId: "plain", model: plain.models[0].id ?? plain.models[0] };
      const opened = await api("POST", "/api/internal/threads", { title: "Review: later", message: "Review the diff.", modelSelection: selection, reportBack: true }, token);
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const { threadId, requestId } = opened.body;
      expect(handoffs().find((node) => node.id === requestId)?.status).toBe("queued");

      const { instances } = (await api("GET", "/api/instances")).body;
      const lapsed = instances.find((instance: any) => instance.instanceId === "lapsed");
      const signedOut = { instanceId: "lapsed", model: lapsed.models.default || lapsed.models.options[0].id };
      const moved = await api("PATCH", `/api/bots/${pm.id}/tasks/${threadId}`, { modelSelection: signedOut });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      release(busy.threadId);

      await expect.poll(() => handoffs().find((node) => node.id === requestId)?.status, { timeout: 15_000 }).toBe("failed");
      expect(handoffs().find((node) => node.id === requestId)?.result).toMatch(/can't run now: it is signed out\. Nothing ran on another model in its place/);
      expect(await taskOf(pm.id, threadId)).toMatchObject({ modelSelection: signedOut });
      expect((await messages(threadId)).filter((message) => message.tool?.name?.startsWith("notice: This thread's model"))).toEqual([]);
      release(pm.threadId);
      await expect.poll(async () => (await botState(pm.id))?.busy, { timeout: 15_000 }).toBe(false);
    } finally {
      await cleanup([pm.id]);
    }
  }, 60_000);
});

describe("coordinate_bots on a teammate", () => {
  it.each([1, 2])("runs three requests in the teammate's one thread, one at a time within capacity %i, returns all results, and leaves the person's selected thread untouched", async (capacity) => {
    expect((await api("PUT", "/api/config", { threads: { maxConcurrentPerBot: capacity } })).status).toBe(200);
    const pm = await createBot("Pam", "gated");
    const qa = await createBot("Quinn", "gated");
    const stream = await openSse(`${base}/api/events`);
    try {
      const originalConversation = await messages(qa.threadId);
      const token = await heldTurn(pm, "Hand the pull requests to QA.");
      // Each request carries its own gate, so each turn in the shared thread is held on its own.
      const gate = (index: number) => `pr-${capacity}-${index}`;
      const opened: any[] = [];
      for (let index = 1; index <= 3; index++) {
        opened.push(await coordinated(token, qa.id, `Test pull request ${index}. [[gate:${gate(index)}]]`));
      }
      const before = await botState(qa.id);
      expect(before.threadId).toBe(qa.threadId);
      const thread = opened[0].threadId;
      expect(opened.map((node) => node.threadId)).toEqual([thread, thread, thread]);
      expect(before.tasks.filter((task: any) => task.openedBy?.botId === pm.id).map((task: any) => [task.threadId, task.openedBy.threadId]))
        .toEqual([[thread, pm.threadId]]);
      expect(dumpOf(gate(2))).toBeUndefined();
      expect(dumpOf(gate(3))).toBeUndefined();
      const chips = (await messages(pm.threadId)).filter((message) => message.threadRef);
      expect(chips.map((chip) => [chip.tool.name, chip.threadRef.botId, chip.threadRef.threadId])).toEqual(
        opened.map(() => ["Sent to Quinn", qa.id, thread]),
      );
      release(pm.threadId);
      for (let index = 0; index < opened.length; index++) {
        const node = opened[index];
        const live = await liveToken(gate(index + 1));
        await expect.poll(() => handoffs().filter(n => n.botId === qa.id && n.status === "running").map(n => n.id), { timeout: 15_000 }).toEqual([node.id]);
        expect(handoffs().filter(n => n.botId === qa.id && n.status === "queued")).toHaveLength(opened.length - index - 1);
        const request = (await messages(thread)).find((message) => message.roomRequest?.id === node.id && message.roomRequest.phase === "request");
        expect(request).toMatchObject({ from: { botId: pm.id } });
        expect(request.text).toContain(`Test pull request ${index + 1}.`);
        expect(dumpOf(gate(index + 1))?.systemPrompt).toContain("coordinate_bots");
        expect((await api("GET", "/api/internal/assignment-status", undefined, live)).status).toBe(200);
        release(gate(index + 1));
        await expect.poll(() => handoffs().find(n => n.id === node.id)?.status, { timeout: 15_000 }).toBe("completed");
      }
      await expect.poll(async () => (await messages(pm.threadId)).filter(
        (message) => message.from?.botId === qa.id && message.roomRequest?.phase === "result",
      ).length, { timeout: 20_000 }).toBe(3);
      await expect.poll(async () => {
        const state = await botState(pm.id);
        return state?.busy === false && state.waitingForTeammates !== true;
      }, { timeout: 15_000 }).toBe(true);
      // The review turn quotes the requests, gate markers included, so the engine files its prompt under the first request's gate.
      expect(promptsOf(gate(1)).at(-1)?.message.content).toContain("Your downstream room requests have settled");
      expect(stream.frames.filter((frame) => frame.kind === "notify" && frame.notification?.botId === qa.id)).toEqual([]);
      // The person's conversation with the teammate records the three hand-offs into one thread as one quiet line that
      // opens it; nothing is marked unread, and the work stays in its own thread.
      expect((await botState(qa.id)).tasks.filter((task: any) => task.unread)).toEqual([]);
      expect((await botState(qa.id)).threadId).toBe(qa.threadId);
      const handedLine = expect.objectContaining({ role: "bot", kind: "activity", threadRef: expect.objectContaining({ botId: qa.id, threadId: thread }),
        tool: expect.objectContaining({ nameCode: "chat.notice.askedMe" }), askedBy: expect.objectContaining({ botId: pm.id, threadIds: [thread] }) });
      expect(await messages(qa.threadId)).toEqual([...originalConversation, handedLine]);
    } finally {
      stream.close();
      await cleanup([pm.id, qa.id]);
      expect((await api("PUT", "/api/config", { threads: { maxConcurrentPerBot: 2 } })).status).toBe(200);
    }
  }, 90_000);

  it("opens a peer thread through the threads route, refuses inaccessible peers and oversized batches, and does not duplicate a retried request", async () => {
    const pm = await createBot("Pam", "gated");
    const near = await createBot("Near", "gated");
    const far = await createBot("Far", "gated");
    const other = await createBot("Other", "gated");
    try {
      const chief = (await bots()).find((bot) => bot.name === "MausBot");
      for (const task of chief?.tasks ?? []) if (task.busy) release(task.threadId);
      await expect.poll(async () => !(await bots()).some((bot) => bot.name === "MausBot" && bot.busy), { timeout: 15_000 }).toBe(true);
      expect((await api("PATCH", `/api/bots/${other.id}`, { section: "Elsewhere", visibility: "admins" })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${far.id}`, { visibility: "admins" })).status).toBe(200);
      const token = await heldTurn(pm, "Coordinate only with the teammate I can reach.");
      const opened = await api("POST", "/api/internal/threads", { toBotId: near.id, title: "Job", message: "go" }, token);
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      expect(opened.body.deprecation).toBeUndefined();
      expect(opened.body.receipts).toEqual([expect.objectContaining({ botId: near.id, outcome: "queued", threadId: expect.any(String) })]);
      const job = opened.body.receipts[0].threadId as string;
      expect(job).not.toBe(near.threadId);
      expect((await botState(near.id)).tasks.find((task: any) => task.threadId === job)).toMatchObject({ title: "Job", openedBy: { botId: pm.id } });
      expect(handoffs().find(node => node.threadId === job)).toMatchObject({ botId: near.id, mode: "work", reply: "resume", text: "go" });
      const send = (botIds: string[]) => api("POST", "/api/internal/coordinate-bots", { botIds, message: "Check it." }, token);
      const outside = await send([other.id]);
      expect(outside.status).toBe(403);
      expect(outside.body.error).toContain("Other is shared with different people from Pam, so nothing was sent.");
      const unlisted = await send([far.id]);
      expect(unlisted.status).toBe(403);
      expect(unlisted.body.error).toContain("Far is shared with different people from Pam, so nothing was sent.");
      expect((await send([near.id, far.id])).status).toBe(403);
      expect((await send([near.id, far.id, other.id, pm.id, "fifth"])).status).toBe(400);
      for (const bot of [other, far]) expect((await botState(bot.id)).tasks).toHaveLength(1);
      expect((await botState(near.id)).tasks).toHaveLength(2);
      const first = await coordinated(token, near.id, "Check it.");
      const retry = await send([near.id]);
      expect(retry.body.receipts).toEqual([expect.objectContaining({ requestId: first.id, detail: expect.stringContaining("already sent") })]);
      expect((await botState(near.id)).tasks).toHaveLength(3);
      expect((await api("PATCH", `/api/bots/${near.id}/tasks/${first.threadId}`, { archivedAt: Date.now() })).status).toBe(200);
      const afterArchive = await send([near.id]);
      expect(afterArchive.body.receipts).toEqual([expect.objectContaining({ requestId: first.id, threadId: first.threadId, detail: expect.stringContaining("already sent") })]);
      expect((await botState(near.id)).tasks).toHaveLength(3);
      expect((await messages(pm.threadId)).filter(message => message.threadRef?.threadId === first.threadId)).toHaveLength(1);
      release(job);
      await expect.poll(() => handoffs().find(node => node.threadId === job)?.status, { timeout: 15_000 }).toBe("completed");
    } finally {
      await cleanup([pm.id, near.id, far.id, other.id]);
    }
  }, 60_000);

  it("reports a deleted queued destination without falling back to the recipient's own conversation", async () => {
    const pm = await createBot("Pam", "gated");
    const qa = await createBot("Quinn", "gated");
    try {
      const originalConversation = await messages(qa.threadId);
      // An accepted handoff dispatches at once: hold Quinn's only slot so the destination is still queued when it is deleted.
      expect((await api("PUT", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
      const hold = (await api("POST", `/api/bots/${qa.id}/tasks`, { title: "Hold the slot" })).body.task;
      rmSync(join(gates, `${hold.threadId}.gate`), { force: true });
      rmSync(join(gates, `${hold.threadId}.json`), { force: true });
      expect((await api("POST", `/api/bots/${qa.id}/messages`, { text: "Hold the slot.", threadId: hold.threadId })).status).toBe(202);
      await expect.poll(async () => (await taskOf(qa.id, hold.threadId))?.busy, { timeout: 15_000 }).toBe(true);
      const token = await heldTurn(pm, "Hand it to QA.");
      const opened = await coordinated(token, qa.id, "Test it.");
      expect((await api("DELETE", `/api/bots/${qa.id}/tasks/${opened.threadId}`)).status).toBe(200);
      release(pm.threadId);
      await expect.poll(() => handoffs().find(node => node.id === opened.id)?.status, { timeout: 15_000 }).toBe("cancelled");
      // The cancelled report resumes Pam; wait for that review turn too.
      await expect.poll(async () => {
        const state = await botState(pm.id);
        return state?.busy === false && state.waitingForTeammates !== true;
      }, { timeout: 15_000 }).toBe(true);
      expect((await messages(pm.threadId)).some(message => message.roomRequest?.id === opened.id && message.roomRequest.phase === "result" && message.tool?.ok === false)).toBe(true);
      release(hold.threadId);
      await expect.poll(async () => (await taskOf(qa.id, hold.threadId))?.busy, { timeout: 15_000 }).toBe(false);
      // Nothing of the work fell back into Quinn's own conversation: only the hand-off's quiet line is there.
      expect(await messages(qa.threadId)).toEqual([...originalConversation, expect.objectContaining({ kind: "activity", threadRef: expect.objectContaining({ threadId: opened.threadId }) })]);
    } finally {
      await cleanup([pm.id, qa.id]);
      expect((await api("PUT", "/api/config", { threads: { maxConcurrentPerBot: 2 } })).status).toBe(200);
    }
  }, 60_000);

  it("still buzzes when a coordinated thread asks the person a question, deep-linked to that thread", async () => {
    const pm = await createBot("Pam", "gated");
    const sage = await createBot("Sage", "curious", "fake-model");
    // On "Ask for approval" a teammate's question is the person's; at Full access the bot that handed the work on answers it.
    for (const bot of [pm, sage]) expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", applyToAllThreads: true })).status).toBe(200);
    const stream = await openSse(`${base}/api/events`);
    try {
      const token = await heldTurn(pm, "Ask Sage.");
      const opened = await coordinated(token, sage.id, "Which colour?");
      release(pm.threadId);
      const frame = await stream.until(
        (candidate) => candidate.kind === "notify" && candidate.notification?.botId === sage.id,
        20_000,
      );
      expect(frame.notification).toMatchObject({ kind: "question", botId: sage.id, threadId: opened.threadId });
      expect(frame.notification.threadId).not.toBe(sage.threadId);
      const card = (await messages(opened.threadId)).findLast((message) => message.kind === "options" && Boolean(message.card));
      expect(card?.card).toMatchObject({ title: "Your bot has a question" });
    } finally {
      stream.close();
      await cleanup([pm.id, sage.id]);
    }
  }, 60_000);
});

describe("post_to_thread", () => {
  it("posts into an open thread of your own or a teammate's as a bot's words, read on its next run or woken now, once per delivery id", async () => {
    const pm = await createBot("Pam", "gated");
    const qa = await createBot("Quinn", "gated");
    try {
      const token = await heldTurn(pm, "Keep the jobs posted.");
      const post = (body: Record<string, unknown>) => api("POST", "/api/internal/post-to-thread", body, token);
      const own = await api("POST", "/api/internal/threads", { title: "Notes", message: "Take notes. [[gate:post-own]]" }, token);
      expect(own.status, JSON.stringify(own.body)).toBe(201);
      const notes = own.body.threadId;
      release("post-own");
      await expect.poll(async () => (await taskOf(pm.id, notes))?.busy, { timeout: 15_000 }).toBe(false);

      // No wake: a row the person sees, nothing starts, and a retry with the same delivery id posts nothing more.
      const quiet = await post({ toThreadId: notes, message: "The build is green.", deliveryId: "build-1" });
      expect(quiet.status, JSON.stringify(quiet.body)).toBe(200);
      expect(quiet.body).toMatchObject({ deliveryId: "build-1", threadId: notes, botName: "Pam", woke: false });
      expect((await post({ toThreadId: notes, message: "The build is green.", deliveryId: "build-1" })).body).toMatchObject({ duplicate: true });
      const rows = (await messages(notes)).filter((message) => message.threadPost);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ role: "bot", kind: "activity", from: { botId: pm.id, name: "Pam" }, tool: { output: "The build is green." },
        threadPost: { deliveryId: "build-1", fromBotId: pm.id, fromThreadId: pm.threadId } });
      expect((await taskOf(pm.id, notes)).busy).toBe(false);
      expect((await post({ toThreadId: "no-such-thread", message: "hi" })).status).toBe(404);
      expect((await post({ toThreadId: notes, message: "hi", deliveryId: "has space" })).status).toBe(400);
      expect((await post({ toThreadId: pm.threadId, message: "hi" })).status).toBeGreaterThanOrEqual(400);

      // That thread's next run reads it first (the thread keeps its engine process, so its prompts stay under its first gate), as information from a bot, never as the person's words; then it is read.
      expect((await api("POST", `/api/bots/${pm.id}/messages`, { text: "Carry on. [[gate:post-own-2]]", threadId: notes })).status).toBe(202);
      await expect.poll(() => [...promptsOf("post-own"), ...promptsOf("post-own-2")].at(-1)?.message.content ?? "", { timeout: 15_000 }).toContain("The build is green.");
      const read = [...promptsOf("post-own"), ...promptsOf("post-own-2")].at(-1).message.content as string;
      expect(read).toContain("message posted into this thread");
      expect(read).toContain("information only");
      expect(read.indexOf("The build is green.")).toBeLessThan(read.indexOf("Carry on."));
      release("post-own-2");
      await expect.poll(async () => (await messages(notes)).find((message) => message.threadPost)?.threadPost.seen, { timeout: 15_000 }).toBe(true);

      // A teammate's thread, woken now.
      const peer = await api("POST", "/api/internal/threads", { toBotId: qa.id, title: "Logs", message: "Look at the logs. [[gate:post-peer]]" }, token);
      expect(peer.status, JSON.stringify(peer.body)).toBe(200);
      const logs: string = peer.body.receipts[0].threadId;
      release("post-peer");
      await expect.poll(async () => (await taskOf(qa.id, logs))?.busy, { timeout: 15_000 }).toBe(false);
      const woken = await post({ toThreadId: logs, message: "Also check the disk. [[gate:post-peer-2]]", wake: true });
      expect(woken.status, JSON.stringify(woken.body)).toBe(200);
      expect(woken.body).toMatchObject({ threadId: logs, botName: "Quinn", woke: true });
      await expect.poll(() => [...promptsOf("post-peer"), ...promptsOf("post-peer-2")].at(-1)?.message.content ?? "", { timeout: 15_000 }).toContain("Also check the disk.");
      expect([...promptsOf("post-peer"), ...promptsOf("post-peer-2")].at(-1).message.content).toContain("Pam");
      release("post-peer-2");
      release(pm.threadId);
    } finally {
      await cleanup([pm.id, qa.id]);
    }
  }, 60_000);
});

describe("list_threads", () => {
  it("recovers a completed handoff from both read tools after its wake has not run", async () => {
    const pm = await createBot("Parker", "gated");
    const qa = await createBot("Quinn", "gated");
    const token = await heldTurn(pm, "Delegate a report and keep this turn open.");
    try {
      const child = await coordinated(token, qa.id, "QA: FINISHED_CHILD_RESULT");
      release(child.threadId);
      await expect.poll(() => handoffs().find((node) => node.id === child.id)?.status, { timeout: 15_000 }).toBe("completed");
      const status = await api("GET", "/api/internal/assignment-status", undefined, token);
      expect(status.status).toBe(200);
      expect(status.body.outstanding).toEqual([]);
      expect(status.body.recentlySettled).toEqual([expect.objectContaining({
        id: child.id, botId: qa.id, botName: "Quinn", status: "completed", finishedAt: expect.any(Number),
      })]);
      expect(status.body.recentlySettled[0].resultPreview).toMatch(/^reply to: /);
      expect(status.body.recentlySettled[0].resultPreview.length).toBeLessThanOrEqual(240);
      expect(status.body.recentlySettled[0]).not.toHaveProperty("result");
      const laterTurn = await mintedToken(pm.id, pm.threadId);
      const full = await api("GET", `/api/internal/assignment-status?id=${child.id}`, undefined, laterTurn);
      expect(full.status, JSON.stringify(full.body)).toBe(200);
      expect(full.body.assignment.result).toContain("QA: FINISHED_CHILD_RESULT");
      const listed = await api("GET", "/api/internal/threads", undefined, token);
      expect(listed.status).toBe(200);
      expect(listed.body.recentlySettled).toEqual(status.body.recentlySettled);
      const other = await api("POST", `/api/bots/${pm.id}/tasks`, { title: "Other conversation", select: false });
      expect(other.status).toBe(201);
      const otherToken = await mintedToken(pm.id, other.body.task.threadId);
      expect((await api("GET", "/api/internal/assignment-status", undefined, otherToken)).body.recentlySettled).toEqual([]);
      expect((await api("GET", "/api/internal/threads", undefined, otherToken)).body.recentlySettled).toEqual([]);
    } finally {
      release(pm.threadId);
      await cleanup([pm.id, qa.id]);
    }
  }, 60_000);

  it("lists your own threads and the ones you opened on a teammate, never a teammate's other threads", async () => {
    const pm = await createBot("Parker", "gated");
    const qa = await createBot("Quinn", "gated");
    try {
      const theirs = await api("POST", `/api/bots/${qa.id}/tasks`, { title: "Quinn's own audit" });
      expect(theirs.status).toBe(201);
      const token = await heldTurn(pm, "Find the tasks I opened for QA.");
      await coordinated(token, qa.id, "QA: PR #77");
      const mine = await api("GET", "/api/internal/threads", undefined, token);
      expect(mine.status).toBe(200);
      const titles = mine.body.threads.map((row: { title: string; botName: string; own: boolean }) => `${row.own ? "own" : row.botName}:${row.title}`);
      expect(titles).toContain("Quinn:@Parker · work");
      expect(titles.some((title: string) => title.startsWith("own:"))).toBe(true);
      expect(titles).not.toContain("Quinn:Quinn's own audit");
      const qaToken = await mintedToken(qa.id, qa.threadId);
      const theirsSeen = await api("GET", "/api/internal/threads", undefined, qaToken);
      expect(theirsSeen.body.threads.every((row: { own: boolean }) => row.own)).toBe(true);
      expect(theirsSeen.body.threads.map((row: { title: string }) => row.title)).toContain("Quinn's own audit");
    } finally {
      await cleanup([pm.id, qa.id]);
    }
  });
});

describe("a Chief of Staff tidying its team (MOCA-202)", () => {
  it("lists and closes threads one teammate opened on another, never a person's thread or for a non-Chief", async () => {
    const chief = await createBot("Charlie", "gated");
    const pm = await createBot("Parker", "gated");
    const qa = await createBot("Quinn", "gated");
    const rio = await createBot("Rio", "gated");
    try {
      expect((await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true })).status).toBe(200);
      const theirs = (await api("POST", `/api/bots/${qa.id}/tasks`, { title: "Quinn's own audit" })).body.task.threadId as string;
      // Parker hands Quinn work, and Quinn's turn is stopped: the handoff
      // never completes, so nothing auto-closes the thread Parker opened.
      const child = await coordinated(await heldTurn(pm, "Ask QA to check PR #90."), qa.id, "QA: PR #90");
      const close = (threadId: string, headers: Record<string, string>) =>
        api("POST", `/api/internal/threads/${threadId}/close`, {}, headers);
      const beforeDispatch = await mintedToken(chief.id, chief.threadId);
      // The runtime dispatches on its next tick once Quinn is free, so the handoff is queued or already running here.
      expect(handoffs().find(node => node.id === child.id)?.status).toMatch(/^(queued|running)$/);
      expect((await api("GET", "/api/internal/threads", undefined, beforeDispatch)).body.threads
        .find((row: any) => row.threadId === child.threadId)?.state).toMatch(/^(queued|running)$/);
      expect((await close(child.threadId, beforeDispatch)).status).toBe(409);
      release(pm.threadId);
      await expect.poll(async () => (await taskOf(qa.id, child.threadId))?.busy, { timeout: 15_000 }).toBe(true);
      expect((await api("POST", `/api/bots/${qa.id}/interrupt`, { threadId: child.threadId })).status).toBe(200);
      await expect.poll(() => handoffs().find(node => node.id === child.id)?.status, { timeout: 15_000 })
        .not.toMatch(/^(queued|running)$/);
      await expect.poll(async () => (await taskOf(qa.id, child.threadId))?.busy, { timeout: 15_000 }).toBe(false);
      expect((await taskOf(qa.id, child.threadId)).closedBy).toBeUndefined();

      // An ordinary teammate still sees and closes only its own work.
      const asRio = await mintedToken(rio.id, rio.threadId);
      const rioRows = (await api("GET", "/api/internal/threads", undefined, asRio)).body.threads as any[];
      expect(rioRows.map((row) => row.threadId)).not.toContain(child.threadId);
      expect((await close(child.threadId, asRio)).status).toBe(403);

      const asChief = await heldTurn(chief, "Tidy the team's finished threads.");
      const rows = (await api("GET", "/api/internal/threads", undefined, asChief)).body.threads as any[];
      expect(rows.find((row) => row.threadId === child.threadId))
        .toMatchObject({ botName: "Quinn", openedBy: "Parker", own: false, state: "idle" });
      expect(rows.map((row) => row.threadId)).not.toContain(theirs);
      expect((await proxyCall(chief.threadId, "list_threads", {})).content[0].text)
        .toContain("on @Quinn, opened by @Parker, idle");

      expect((await close(theirs, asChief)).status).toBe(403);
      const closed = await close(child.threadId, asChief);
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect((await taskOf(qa.id, child.threadId)).closedBy).toMatchObject({ botId: chief.id, name: "Charlie" });
      expect((await taskOf(qa.id, theirs)).closedBy).toBeUndefined();
    } finally {
      release(chief.threadId);
      release(pm.threadId);
      await cleanup([chief.id, pm.id, qa.id, rio.id]);
    }
  }, 60_000);

  it("closes your own thread, auto-closes completed peer work, and refuses other or running threads", async () => {
    const pm = await createBot("Parker", "gated");
    const qa = await createBot("Quinn", "gated");
    try {
      let token = await heldTurn(pm, "Ask QA to check this, then close its completed task.");
      const close = (threadId: string, headers = token) => api("POST", `/api/internal/threads/${threadId}/close`, {}, headers);
      const theirs = (await api("POST", `/api/bots/${qa.id}/tasks`, { title: "Quinn's own audit" })).body.task.threadId as string;
      expect((await close(theirs)).status).toBe(403);
      const child = await coordinated(token, qa.id, "QA: PR #78");
      const opened = { body: child };
      expect((await close(child.threadId)).status).toBe(409);
      release(child.threadId);
      release(pm.threadId);
      await expect.poll(() => handoffs().find(node => node.id === child.id)?.status, { timeout: 15_000 }).toBe("completed");
      await expect.poll(async () => (await taskOf(qa.id, child.threadId)).closedBy, { timeout: 15_000 })
        .toMatchObject({ botId: pm.id, name: "Parker" });
      // The settled handoff wakes Parker once more on this thread. Between the first turn's end and that wake's start Parker
      // is not busy, so a message sent then queues behind the wake: wait until the wake has started, then until it ends.
      await expect.poll(() => promptsOf(pm.threadId).some((prompt) => JSON.stringify(prompt).includes("Your downstream room requests have settled.")), { timeout: 15_000 }).toBe(true);
      token = await heldTurn(pm, "Close the completed QA task.");
      const closed = await close(opened.body.threadId);
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject({ closed: true, alreadyClosed: true, title: "@Parker · work", botName: "Quinn" });
      expect((await taskOf(qa.id, opened.body.threadId)).closedBy).toMatchObject({ botId: pm.id, name: "Parker" });
      const listed = (await api("GET", "/api/internal/threads", undefined, token)).body.threads as any[];
      expect(listed.find((row) => row.threadId === opened.body.threadId)).toMatchObject({ state: "closed" });
      expect((await close(opened.body.threadId)).body).toMatchObject({ closed: true, alreadyClosed: true });
      expect((await messages(opened.body.threadId)).filter((message) => message.tool?.name === "Closed by @Parker")).toHaveLength(0);
      const own = (await api("POST", `/api/bots/${pm.id}/tasks`, { title: "Notes" })).body.task.threadId as string;
      expect((await close(own)).status).toBe(200);
      expect((await taskOf(pm.id, own)).closedBy).toMatchObject({ name: "Parker" });
      expect((await close(pm.threadId)).status).toBe(400);
      rmSync(join(gates, `${own}.gate`), { force: true });
      rmSync(join(gates, `${own}.json`), { force: true });
      expect((await api("POST", `/api/bots/${pm.id}/messages`, { text: "One more thing.", threadId: own })).status).toBe(202);
      await expect.poll(async () => (await taskOf(pm.id, own))?.busy, { timeout: 15_000 }).toBe(true);
      expect(await taskOf(pm.id, own)).not.toHaveProperty("closedBy");
      release(own);
      const asQuinn = await mintedToken(qa.id, qa.threadId);
      expect((await close(qa.threadId, asQuinn)).status).toBe(400);
      const busyOther = (await api("POST", `/api/bots/${qa.id}/tasks`, { title: "Busy one" })).body.task.threadId as string;
      rmSync(join(gates, `${busyOther}.gate`), { force: true });
      rmSync(join(gates, `${busyOther}.json`), { force: true });
      expect((await api("POST", `/api/bots/${qa.id}/messages`, { text: "Work here.", threadId: busyOther })).status).toBe(202);
      await expect.poll(async () => (await taskOf(qa.id, busyOther))?.busy, { timeout: 15_000 }).toBe(true);
      expect((await close(busyOther, asQuinn)).status).toBe(409);
      release(busyOther);
    } finally {
      await cleanup([pm.id, qa.id]);
    }
  });
});
