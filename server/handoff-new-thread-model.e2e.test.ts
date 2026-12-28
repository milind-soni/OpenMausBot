import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const KEY = "handoff-new-thread-model";
const sonnet = { instanceId: "claude", model: "claude-sonnet-5" };
const opus = { instanceId: "claude", model: "claude-opus-5", effort: "high" as const };
let session: VerificationServer;

beforeAll(async () => {
  session = await launchVerificationServer({ ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY });
}, 60_000);
afterAll(async () => { await session?.close(); });

async function api(method: string, path: string, body?: unknown, token?: string) {
  const response = await fetch(session.info.url + path, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : { origin: session.info.url }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json() as any };
}

async function ok(method: string, path: string, body?: unknown, token?: string) {
  const result = await api(method, path, body, token);
  expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300);
  return result.body;
}

async function newBot(name: string) {
  const { bot } = await runControlOmb(["new-bot", "--name", name, "--url", session.info.url]) as { bot: { id: string; threadId: string } };
  await ok("PATCH", `/api/bots/${bot.id}/tasks/${(await profile(bot.id)).threadId}`, { modelSelection: sonnet, updateBotDefault: true });
  return bot.id;
}

const profile = async (botId: string) => (await ok("GET", "/api/bots")).bots.find((bot: any) => bot.id === botId);
const task = async (botId: string, threadId: string) => (await profile(botId)).tasks.find((row: any) => row.threadId === threadId);
const mint = async (botId: string, threadId: string) => {
  const response = await fetch(session.info.url + "/api/testing/internal-capability", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": KEY },
    body: JSON.stringify({ botId, threadId, kind: "agents" }), signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json() as any;
  expect(response.status, JSON.stringify(body)).toBe(201);
  return body.token as string;
};

it("opens a coordinate_bots thread \"new\" on the same model a person-opened new thread uses", async () => {
  const chief = await newBot("Dispatch chief");
  const helper = await newBot("Dispatch helper");
  const main = (await profile(helper)).threadId as string;
  await ok("PATCH", `/api/bots/${helper}/tasks/${main}`, { modelSelection: opus });
  expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, newThreadModel: opus });
  expect(await task(helper, await ok("POST", `/api/bots/${helper}/tasks`, { title: "By hand", select: false }).then((body) => body.task.threadId as string)))
    .toMatchObject({ modelSelection: opus, followsBotModel: false });

  const sent = await ok("POST", "/api/internal/coordinate-bots", {
    botIds: [helper], message: "Check the export on the model this bot's new threads use.", thread: "new", reply: "none",
  }, await mint(chief, (await profile(chief)).threadId));
  expect(sent.receipts).toHaveLength(1);
  const handed = sent.receipts[0].threadId as string;
  expect(await task(helper, handed)).toMatchObject({ modelSelection: opus, followsBotModel: false });
  expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, newThreadModel: opus });
}, 60_000);

it("keeps a hand-off on the bot's model when the latest pick cannot run, and a report-back thread on the conversation it was opened from", async () => {
  const chief = await newBot("Fallback chief");
  const helper = await newBot("Fallback helper");
  const main = (await profile(helper)).threadId as string;
  const side = (await ok("POST", `/api/bots/${helper}/tasks`, { title: "Side", select: false })).task.threadId as string;
  await ok("PATCH", `/api/bots/${helper}/tasks/${side}`, { modelSelection: opus });
  expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, newThreadModel: opus });
  expect(await task(helper, main)).toMatchObject({ modelSelection: sonnet, followsBotModel: true });

  const reported = await ok("POST", "/api/internal/threads", {
    title: "Report back", message: "Summarise the side thread from this conversation's model.", reportBack: true,
  }, await mint(helper, main));
  expect(await task(helper, reported.threadId)).toMatchObject({ modelSelection: sonnet, followsBotModel: true });

  const gone = { instanceId: "no-such-engine", model: "old-model" };
  await ok("PATCH", `/api/bots/${helper}/tasks/${side}`, { modelSelection: gone, resetApprovalToAsk: true });
  expect((await profile(helper)).newThreadModel).toEqual(gone);
  const sent = await ok("POST", "/api/internal/coordinate-bots", {
    botIds: [helper], message: "This pick cannot run, so use the bot's model.", thread: "new", reply: "none",
  }, await mint(chief, (await profile(chief)).threadId));
  expect(await task(helper, sent.receipts[0].threadId)).toMatchObject({ modelSelection: sonnet, followsBotModel: true });
}, 60_000);

// Claude offers low through max. ultra is a real effort level the live engine rejects.
const rejected = { ...opus, effort: "ultra" as const };
const grant = ["mcp__docs__read"];
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function client(info: VerificationServer["info"]) {
  const api = async (method: string, path: string, body?: unknown, token?: string) => {
    const response = await fetch(info.url + path, {
      method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : { origin: info.url }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const ok = async (method: string, path: string, body?: unknown, token?: string) => {
    const result = await api(method, path, body, token);
    expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300);
    return result.body;
  };
  const profile = async (botId: string) => (await ok("GET", "/api/bots")).bots.find((bot: any) => bot.id === botId);
  const task = async (botId: string, threadId: string) => (await profile(botId)).tasks.find((row: any) => row.threadId === threadId);
  const mint = async (botId: string, threadId: string) => {
    const response = await fetch(info.url + "/api/testing/internal-capability", {
      method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": KEY },
      body: JSON.stringify({ botId, threadId, kind: "agents" }), signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json() as any;
    expect(response.status, JSON.stringify(body)).toBe(201);
    return body.token as string;
  };
  const newBot = async (name: string) => {
    const { bot } = await runControlOmb(["new-bot", "--name", name, "--url", info.url]) as { bot: { id: string } };
    await ok("PATCH", `/api/bots/${bot.id}/tasks/${(await profile(bot.id)).threadId}`, { modelSelection: sonnet, updateBotDefault: true });
    return bot.id;
  };
  return { ok, profile, task, mint, newBot };
}

async function restart(fixture: VerificationServer, rewrite: (bots: any[]) => void): Promise<ChildProcess> {
  const { url, dataDir, logPath } = fixture.info;
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const file = join(dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(file, "utf8"));
  rewrite(bots);
  writeFileSync(file, JSON.stringify(bots), { mode: 0o600 });
  const env = verificationServerEnvironment({ ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY }, dataDir, Number(new URL(url).port));
  const log = openSync(logPath, "a", 0o600);
  const child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
  closeSync(log);
  const tail = () => { try { return `\n${readFileSync(logPath, "utf8").slice(-2_000)}`; } catch { return ""; } };
  const deadline = Date.now() + hostTimeout(20_000);
  try {
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`restarted server exited; see ${logPath}${tail()}`);
      try {
        const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) });
        const body = response.ok ? await response.json() as { app?: string } : null;
        if (body?.app === "openmausbot") return child;
      } catch {}
      if (Date.now() >= deadline) throw new Error(`restarted server did not become ready; see ${logPath}${tail()}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  } catch (error) {
    await waitForExit(child, { signal: "SIGTERM" });
    throw error;
  }
}

describe("a saved effort the live engine no longer offers", () => {
  let fixture: VerificationServer;
  let restarted: ChildProcess | undefined;
  let chief: string;
  let helper: string;
  let kept: string;
  const use = () => client(fixture.info);

  beforeAll(async () => {
    fixture = await launchVerificationServer({ ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY });
    const { ok, profile, newBot } = use();
    chief = await newBot("Stale chief");
    helper = await newBot("Stale helper");
    kept = await newBot("Level keeper");
    await ok("PATCH", `/api/bots/${helper}/tasks/${(await profile(helper)).threadId}`, { modelSelection: opus });
    await ok("PATCH", `/api/bots/${kept}`, { approvalMode: "edits", alwaysAllow: grant });
    await ok("PATCH", `/api/bots/${kept}/tasks/${(await profile(kept)).threadId}`, { modelSelection: opus });
    expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, newThreadModel: opus });
    expect(await profile(kept)).toMatchObject({ approvalMode: "edits", alwaysAllow: grant, newThreadModel: opus });
    restarted = await restart(fixture, (bots) => {
      const stale = bots.find((bot) => bot.id === helper);
      const level = bots.find((bot) => bot.id === kept);
      stale.newThreadModel = rejected;
      level.approvalMode = "custom";
    });
  }, hostTimeout(90_000));
  afterAll(async () => {
    await waitForExit(restarted, { signal: "SIGTERM" });
    await fixture?.close();
  });

  it("matches the person-opened thread, which falls back to the bot's model", async () => {
    const { ok, profile, task, mint } = use();
    expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, newThreadModel: rejected });
    const byHand = await task(helper, (await ok("POST", `/api/bots/${helper}/tasks`, { title: "By hand", select: false })).task.threadId as string);
    expect(byHand).toMatchObject({ modelSelection: sonnet, followsBotModel: true });
    const sent = await ok("POST", "/api/internal/coordinate-bots", {
      botIds: [helper], message: "The saved effort is no longer offered, so use the bot's model.", thread: "new", reply: "none",
    }, await mint(chief, (await profile(chief)).threadId));
    expect(await task(helper, sent.receipts[0].threadId)).toMatchObject({ modelSelection: byHand.modelSelection, followsBotModel: byHand.followsBotModel });
  }, hostTimeout(60_000));

  it("keeps a consult's standing thread on the bot's level, and caps a fresh consult at Ask when that level does not carry", async () => {
    const { ok, profile, task, mint } = use();
    expect(await profile(kept)).toMatchObject({ modelSelection: sonnet, newThreadModel: opus, approvalMode: "custom", alwaysAllow: grant });
    const token = await mint(chief, (await profile(chief)).threadId);
    const fresh = await ok("POST", "/api/internal/coordinate-bots", {
      botIds: [kept], message: "Which format should a new thread on the picked model use?", thread: "new", consult: true,
    }, token);
    expect(await task(kept, fresh.receipts[0].threadId)).toMatchObject({ modelSelection: opus, followsBotModel: false, approvalMode: "ask", alwaysAllow: [] });
    const standing = await ok("POST", "/api/internal/coordinate-bots", {
      botIds: [kept], message: "Which format should the standing thread keep?", thread: "standing", consult: true,
    }, token);
    expect(await task(kept, standing.receipts[0].threadId)).toMatchObject({ approvalMode: "custom", alwaysAllow: grant });
    expect(await profile(kept)).toMatchObject({ approvalMode: "custom", alwaysAllow: grant });
  }, hostTimeout(60_000));
});

describe("a Chief's fresh consult on a Codex pick", () => {
  let fixture: VerificationServer;
  const use = () => client(fixture.info);

  beforeAll(async () => {
    fixture = await launchVerificationServer(
      { ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY },
      undefined, undefined, undefined, undefined, undefined, ["codex"],
    );
  }, hostTimeout(90_000));
  afterAll(async () => { await fixture?.close(); });

  it.each([
    { chiefMode: "full", helperMode: "edits" },
    { chiefMode: "edits", helperMode: "ask" },
  ])("stays at Ask with a Chief on $chiefMode and a helper on $helperMode", async ({ chiefMode, helperMode }) => {
    const { ok, profile, task, mint, newBot } = use();
    const chief = await newBot("Consult chief");
    const helper = await newBot("Codex consult");
    await ok("PATCH", `/api/bots/${chief}`, { chiefOfStaff: true });
    const chiefThread = (await profile(chief)).threadId as string;
    if (chiefMode === "edits") await ok("PATCH", `/api/bots/${chief}/tasks/${chiefThread}`, { approvalMode: chiefMode });
    await ok("PATCH", `/api/bots/${helper}`, { approvalMode: helperMode });
    const codex = {
      instanceId: "codex",
      model: (await ok("GET", "/api/instances")).instances.find((entry: { instanceId: string }) => entry.instanceId === "codex").models.default as string,
    };
    await ok("PATCH", `/api/bots/${helper}/tasks/${(await profile(helper)).threadId}`, { modelSelection: codex, resetApprovalToAsk: true });
    expect(await profile(chief)).toMatchObject({ chiefOfStaff: true, approvalMode: "full" });
    if (chiefMode === "edits") expect(await task(chief, chiefThread)).toMatchObject({ approvalMode: chiefMode });
    expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, approvalMode: helperMode, newThreadModel: codex });

    const fresh = await ok("POST", "/api/internal/coordinate-bots", {
      botIds: [helper], message: "Which format should a new thread on the picked Codex model use?", thread: "new", consult: true,
    }, await mint(chief, chiefThread));
    expect(await task(helper, fresh.receipts[0].threadId)).toMatchObject({
      modelSelection: codex, followsBotModel: false, approvalMode: "ask", alwaysAllow: [],
    });
    expect(await profile(helper)).toMatchObject({ approvalMode: helperMode, modelSelection: sonnet, newThreadModel: codex });
  }, hostTimeout(60_000));
});

it("dispatches fresh work to another teammate when one has reached its turn limit", async () => {
  const chief = await newBot("Batch chief");
  const first = await newBot("First worker");
  const second = await newBot("Second worker");
  const token = await mint(chief, (await profile(chief)).threadId);
  const send = (botIds: string[], message: string) => api("POST", "/api/internal/coordinate-bots", {
    botIds, message, thread: "new", reply: "none",
  }, token);
  for (let i = 0; i < 5; i++) {
    expect((await send([first], `Check item ${i}`)).status).toBe(200);
  }
  const batch = await send([first, second], "Check the final item");
  expect(batch.status).toBe(200);
  expect(batch.body.receipts).toMatchObject([
    { botId: first, outcome: "failed" },
    { botId: second, outcome: "queued" },
  ]);
  expect(await task(second, batch.body.receipts[1].threadId)).toBeDefined();
  const start = (toBotId: string) => api("POST", "/api/internal/threads", { toBotId, title: "Next", message: "Check another item" }, token);
  expect((await start(first)).status).toBe(429);
  expect((await start(second)).status).toBe(200);
  expect((await send([first], "One too many")).status).toBe(429);
}, 60_000);
