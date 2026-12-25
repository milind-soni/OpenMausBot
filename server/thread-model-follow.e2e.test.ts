import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";

const SPARE = "spare";
const FAKE_CLI = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
const lines = (path: string): unknown[] => existsSync(path)
  ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const notice = (message: any) => typeof message.tool?.name === "string" && message.tool.name.includes("isn't available, so it now uses");

const ON_SPARE = { instanceId: SPARE, model: "claude-opus-5" };
const ON_BOTS_ENGINE = { instanceId: "claude", model: "claude-opus-5" };
const ON_BOTS_ENGINE_HIGH = { ...ON_BOTS_ENGINE, effort: "high" };

type Engines = { spare?: "missing" | "disabled" | "signed-out"; claude?: "unavailable" | "signed-out" };

let fixture: VerificationServer;
let ada: string;
const threads = new Map<object, string>();
// The data folder with Ada and her thread on each model above, made once while both engines worked. Every test starts its
// server from a fresh copy, at the path the folder was made at: links and settings inside name it.
let prepared: string;

const promptFile = (dataDir: string, instance: string) => join(dataDir, `${instance}-prompts.jsonl`);
const prompts = (instance: "claude" | typeof SPARE) => lines(promptFile(fixture.info.dataDir, instance));
const control = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
const api = async (method: string, path: string, body?: unknown) => {
  const { url } = fixture.info;
  const response = await fetch(url + path, {
    method, headers: { "content-type": "application/json", origin: url },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
  return result;
};

function setEngines(config: Record<string, any>, dataDir: string, engines: Engines) {
  const signedOut = { FAKE_CLAUDE_AUTH: "out", FAKE_CLAUDE_MODE: "not-logged-in" };
  config.instances.claude = { ...config.instances.claude, config: {
    ...config.instances.claude.config,
    ...(engines.claude === "unavailable" ? { cli: join(dataDir, "missing-claude") } : {}),
  }, environment: {
    FAKE_CLAUDE_PROMPTS: promptFile(dataDir, "claude"), ...(engines.claude === "signed-out" ? signedOut : {}),
  } };
  delete config.instances[SPARE];
  if (engines.spare !== "missing") {
    const configDir = join(dataDir, "spare-claude");
    mkdirSync(configDir, { recursive: true });
    config.instances[SPARE] = {
      driver: "claudeAgent", displayName: "Spare Claude", config: { cli: FAKE_CLI, configDir },
      ...(engines.spare === "disabled" ? { enabled: false } : {}),
      environment: { FAKE_CLAUDE_PROMPTS: promptFile(dataDir, SPARE), ...(engines.spare === "signed-out" ? signedOut : {}) },
    };
  }
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    (config, dataDir) => setEngines(config, dataDir, {}));
  // Reading the engines is where the server learns who is signed in.
  await api("GET", "/api/instances");
  // Chief first makes the starter its team's Chief, which answers a teammate's failed run with a Problems to look at turn
  // of its own on Claude, whose prompts these tests count. Stepped down, only the threads under test run.
  const { bots } = await api("GET", "/api/bots") as { bots: Array<{ id: string; chiefOfStaff?: boolean }> };
  const starter = bots.find((bot) => bot.chiefOfStaff)!;
  await api("PATCH", `/api/bots/${starter.id}`, { chiefOfStaff: false });
  ada = (await control("new-bot", "--name", "Ada")).bot.id;
  for (const own of [ON_SPARE, ON_BOTS_ENGINE, ON_BOTS_ENGINE_HIGH]) {
    const { task } = await api("POST", `/api/bots/${ada}/tasks`, { title: "Own model" });
    await api("PATCH", `/api/bots/${ada}/tasks/${task.threadId}`, { modelSelection: own });
    threads.set(own, task.threadId);
  }
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  prepared = `${fixture.info.dataDir}-prepared`;
  cpSync(fixture.info.dataDir, prepared, { recursive: true });
}, 120_000);

afterAll(async () => {
  await fixture?.close();
  if (prepared) await removeTempDir(prepared);
});

async function withEngines(engines: Engines, check: () => Promise<void>) {
  const { dataDir, url, logPath } = fixture.info;
  await removeTempDir(dataDir);
  cpSync(prepared, dataDir, { recursive: true });
  const configPath = join(dataDir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  setEngines(config, dataDir, engines);
  writeFileSync(configPath, JSON.stringify(config));
  const log = openSync(logPath, "a", 0o600);
  const server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
  });
  closeSync(log);
  try {
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    await api("GET", "/api/instances");
    await check();
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    console.info(JSON.stringify({ logPath }));
  }
}

async function threadOn(own: { instanceId: string; model: string }) {
  const threadId = threads.get(own)!;
  const profile = async () => (await api("GET", "/api/bots")).bots.find((entry: any) => entry.id === ada);
  const thread = async () => (await profile()).tasks.find((entry: any) => entry.threadId === threadId);
  expect(await thread()).toMatchObject({ modelSelection: own, followsBotModel: false });
  return { bot: await profile(), threadId, thread };
}

async function sendAndSettle(threadId: string, text: string, status = "settled") {
  await control("send", "--bot", ada, "--task", threadId, "--text", text);
  expect((await control("wait", "--bot", ada, "--task", threadId, "--timeout", "30")).status).toBe(status);
  return (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
}

it.each([
  ["missing", "claude-opus-5"],
  ["disabled", "Spare Claude · Claude Opus 5"],
] as const)("runs a thread whose engine is %s on its bot's model, once, and the thread follows the bot", async (state, ownName) => {
  await withEngines({ spare: state }, async () => {
    const { bot, threadId, thread } = await threadOn(ON_SPARE);
    const messages = await sendAndSettle(threadId, "FOLLOW_THE_BOT_4K");
    expect(prompts("claude")).toHaveLength(1);
    expect(prompts(SPARE)).toHaveLength(0);
    expect(messages.filter(notice)).toHaveLength(1);
    expect(messages.find(notice).tool.name).toBe(
      `notice: This thread's model (${ownName}) isn't available, so it now uses Ada's model (Verification fixture · Claude Sonnet 5.5).`,
    );
    expect(messages.findLast((message) => message.role === "bot" && message.kind === "text")).toMatchObject({ turnSucceeded: true });
    expect(bot.modelSelection).toEqual({ instanceId: "claude", model: "claude-sonnet-5-5" });
    expect(await thread()).toMatchObject({ modelSelection: bot.modelSelection, followsBotModel: true });
    const again = await sendAndSettle(threadId, "STILL_FOLLOWING_5L");
    expect(again.filter(notice)).toHaveLength(1);
    expect(prompts("claude")).toHaveLength(2);
  });
}, 120_000);

it("gives way to a signed-out engine when the bot's model is on another engine that can run", async () => {
  await withEngines({ spare: "signed-out" }, async () => {
    const { threadId, thread } = await threadOn(ON_SPARE);
    const messages = await sendAndSettle(threadId, "SIGNED_OUT_ELSEWHERE_6M");
    expect(prompts(SPARE)).toHaveLength(0);
    expect(prompts("claude")).toHaveLength(1);
    expect(messages.filter(notice)).toHaveLength(1);
    expect(messages.find(notice).tool.name).toContain("This thread's model (Spare Claude · Claude Opus 5) isn't available");
    expect((await thread()).followsBotModel).toBe(true);
  });
}, 120_000);

it("keeps the sign-in failure when the bot's model is on the same signed-out engine", async () => {
  await withEngines({ claude: "signed-out" }, async () => {
    const { threadId, thread } = await threadOn(ON_BOTS_ENGINE);
    const messages = await sendAndSettle(threadId, "SAME_ENGINE_SIGN_IN_7N", "needs-user");
    expect(messages.filter(notice)).toHaveLength(0);
    expect(messages.findLast((message) => message.kind === "activity" && message.tool?.name?.startsWith("error:"))?.tool)
      .toMatchObject({ ok: false, setup: true });
    expect(prompts("claude")).toHaveLength(1);
    expect(await thread()).toMatchObject({ modelSelection: { instanceId: "claude", model: "claude-opus-5" }, followsBotModel: false });
  });
}, 120_000);

it("keeps the picked model and thinking level when its engine and the bot's engine are unavailable", async () => {
  await withEngines({ claude: "unavailable" }, async () => {
    const { threadId, thread } = await threadOn(ON_BOTS_ENGINE_HIGH);
    const messages = await sendAndSettle(threadId, "SAME_ENGINE_UNAVAILABLE_8P", "failed");
    expect(messages.filter(notice)).toHaveLength(0);
    expect(prompts("claude")).toHaveLength(0);
    expect(await thread()).toMatchObject({ modelSelection: ON_BOTS_ENGINE_HIGH, followsBotModel: false });
  });
}, 120_000);
