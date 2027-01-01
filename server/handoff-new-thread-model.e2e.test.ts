import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { callTool, toolCallContextFromEnv } from "./drivers/agents-call.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";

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

it("opens a new teammate thread on the model this call picks, without changing the bot default or its other threads", async () => {
  const chief = await newBot("Pick chief");
  const helper = await newBot("Pick helper");
  const before = await profile(helper);
  const sent = await ok("POST", "/api/internal/coordinate-bots", {
    botIds: [helper], message: "Review the export independently on another model.", thread: "new", reply: "none", title: "Independent review", modelSelection: opus,
  }, await mint(chief, (await profile(chief)).threadId));
  expect(sent.receipts).toHaveLength(1);
  const handed = sent.receipts[0].threadId as string;
  expect(await task(helper, handed)).toMatchObject({ title: "Independent review", modelSelection: opus, followsBotModel: false });
  expect(sent.receipts[0].detail.endsWith(" · Verification fixture · Claude Opus 5")).toBe(true);
  expect(sent.receipts[0].detail).not.toContain("Claude Opus 5".repeat(2));
  const after = await profile(helper);
  expect(after).toMatchObject({ modelSelection: before.modelSelection, approvalMode: before.approvalMode });
  expect(after.alwaysAllow).toEqual(before.alwaysAllow);
  expect(after.newThreadModel).toBe(before.newThreadModel);
  expect(await task(helper, before.threadId)).toMatchObject({ modelSelection: before.modelSelection });
}, 60_000);

it("takes the choice as the JSON text the tool asks for, and refuses text it cannot read without opening a thread", async () => {
  const chief = await newBot("JSON chief");
  const helper = await newBot("JSON helper");
  const threadId = (await profile(chief)).threadId;
  const context = toolCallContextFromEnv({ OMB_HARNESS_URL: session.info.url, OMB_COMMS_TOKEN: await mint(chief, threadId), OMB_BOT_ID: chief, OMB_THREAD_ID: threadId });
  const before = (await profile(helper)).tasks.length;
  const hand = (model_selection: unknown) => callTool("coordinate_bots", { bot_ids: [helper], message: "Review it from JSON.", thread: "new", reply: "none", model_selection }, context);
  for (const bad of ['{"instanceId":"claude",', '["claude"]', "claude-opus-5"]) {
    const refused = await hand(bad);
    expect(refused.isError, bad).toBe(true);
    expect(refused.text).toContain('{"model_selection":{"instanceId":"codex","model":"gpt-5"}}');
  }
  expect((await profile(helper)).tasks).toHaveLength(before);
  const sent = await hand(JSON.stringify({ ...opus, variant: "" }));
  expect(sent.isError, sent.text).toBeFalsy();
  const opened = (await profile(helper)).tasks.filter((row: any) => row.openedBy?.pickedModel);
  expect(opened).toEqual([expect.objectContaining({ modelSelection: opus })]);
}, 60_000);

it("keeps today's behaviour when model_selection is left out", async () => {
  const chief = await newBot("Plain chief");
  const helper = await newBot("Plain helper");
  const sent = await ok("POST", "/api/internal/coordinate-bots", {
    botIds: [helper], message: "Do this on the bot's usual model.", thread: "new", reply: "none",
  }, await mint(chief, (await profile(chief)).threadId));
  expect(await task(helper, sent.receipts[0].threadId)).toMatchObject({ modelSelection: sonnet, followsBotModel: true });
  expect(sent.receipts[0].detail).not.toContain("Verification fixture · Claude Sonnet 5");

  const before = new Set(((await profile(helper)).tasks as any[]).map((row) => row.threadId));
  const threadId = (await profile(chief)).threadId as string;
  const context = toolCallContextFromEnv({ OMB_HARNESS_URL: session.info.url, OMB_COMMS_TOKEN: await mint(chief, threadId), OMB_BOT_ID: chief, OMB_THREAD_ID: threadId });
  for (const [message, selection] of [
    ["Do this on the bot's usual model with a null choice.", null],
    ['Do this on the bot\'s usual model with an empty choice.', ""],
  ] as const) {
    const result = await callTool("coordinate_bots", { bot_ids: [helper], message, thread: "new", reply: "none", model_selection: selection }, context);
    expect(result.isError, result.text).toBeFalsy();
  }
  const opened = ((await profile(helper)).tasks as any[]).filter((row) => !before.has(row.threadId));
  expect(opened).toHaveLength(2);
  for (const row of opened) expect(row).toMatchObject({ modelSelection: sonnet, followsBotModel: true });
  expect(opened.every((row) => row.openedBy?.pickedModel === undefined)).toBe(true);
}, 60_000);

it("refuses an explicit model for standings, answers, amendments, unknown models and rooms without opening a thread", async () => {
  const chief = await newBot("Refuse chief");
  const helper = await newBot("Refuse helper");
  const token = await mint(chief, (await profile(chief)).threadId);
  const before = (await profile(helper)).tasks.length;
  const refusals = [
    [{ botIds: [helper], message: "Review.", modelSelection: opus }, 'thread "new"'],
    [{ botIds: [helper], message: "Review.", thread: "new", modelSelection: { instanceId: "claude", model: "no-such-model" } }, "is not offered"],
    [{ botIds: [helper], message: "Review.", thread: "new", modelSelection: { instanceId: "no-such-engine", model: "model" } }, "unavailable"],
    [{ botIds: [helper], message: "Answer.", thread: "new", answers: "a1", modelSelection: opus }, "answers or amend"],
    [{ botIds: [helper], message: "Amend.", thread: "new", amend: true, modelSelection: opus }, "answers or amend"],
  ] as const;
  for (const [body, said] of refusals) {
    const refused = await api("POST", "/api/internal/coordinate-bots", body, token);
    expect(refused.status, JSON.stringify(body)).toBe(400);
    expect(String(refused.body.error), JSON.stringify(body)).toContain(said);
  }
  expect((await profile(helper)).tasks).toHaveLength(before);

  const group = (await ok("POST", "/api/groups", {
    name: "Model room", memberIds: [chief, helper], setup: { bulletin: "", defaultResponder: { kind: "member", botId: chief } },
  })).group;
  const roomToken = await mint(chief, group.threadId);
  for (const [body, tokenToUse] of [
    [{ botIds: [helper], message: "Review in its room.", thread: "new", modelSelection: opus }, roomToken],
    [{ groupId: group.id, botIds: [helper], message: "Review in that room.", thread: "new", modelSelection: opus }, token],
  ] as const) {
    const refused = await api("POST", "/api/internal/coordinate-bots", body, tokenToUse);
    expect(refused.status, JSON.stringify(body)).toBe(400);
    expect(String(refused.body.error)).toContain("not in a room");
  }
  expect((await profile(helper)).tasks).toHaveLength(before);
}, 60_000);

it("opens two threads when the same bot gets the same message twice on different models in one turn", async () => {
  const chief = await newBot("Twice chief");
  const helper = await newBot("Twice helper");
  const token = await mint(chief, (await profile(chief)).threadId);
  const message = "Run the same independent check.";
  const first = await ok("POST", "/api/internal/coordinate-bots", { botIds: [helper], message, thread: "new", reply: "none", modelSelection: opus }, token);
  const second = await ok("POST", "/api/internal/coordinate-bots", { botIds: [helper], message, thread: "new", reply: "none", modelSelection: sonnet }, token);
  expect(first.receipts[0]).toMatchObject({ outcome: "queued" });
  expect(second.receipts[0]).toMatchObject({ outcome: "queued" });
  expect(second.receipts[0].threadId).not.toBe(first.receipts[0].threadId);
  expect(await task(helper, first.receipts[0].threadId)).toMatchObject({ modelSelection: opus, followsBotModel: false });
  expect(await task(helper, second.receipts[0].threadId)).toMatchObject({ modelSelection: sonnet });
  expect(second.receipts[0].detail).not.toContain("already sent");
}, 60_000);

it("keeps one thread and says already sent for a repeat with no model", async () => {
  const chief = await newBot("Repeat chief");
  const plain = await newBot("Repeat plain");
  const token = await mint(chief, (await profile(chief)).threadId);
  const before = (await profile(plain)).tasks.length;
  const first = await ok("POST", "/api/internal/coordinate-bots", { botIds: [plain], message: "Same plain brief.", thread: "new", reply: "none" }, token);
  const repeat = await ok("POST", "/api/internal/coordinate-bots", { botIds: [plain], message: "Same plain brief.", thread: "new", reply: "none" }, token);
  expect(repeat.receipts[0].threadId).toBe(first.receipts[0].threadId);
  expect(repeat.receipts[0].detail).toContain("already sent");
  expect((await profile(plain)).tasks).toHaveLength(before + 1);
}, 60_000);

it("keeps one thread and says already sent for a repeat with the same explicit model", async () => {
  const chief = await newBot("Repeat picked chief");
  const picked = await newBot("Repeat picked helper");
  const token = await mint(chief, (await profile(chief)).threadId);
  const before = (await profile(picked)).tasks.length;
  const first = await ok("POST", "/api/internal/coordinate-bots", { botIds: [picked], message: "Same picked brief.", thread: "new", reply: "none", modelSelection: opus }, token);
  const repeat = await ok("POST", "/api/internal/coordinate-bots", { botIds: [picked], message: "Same picked brief.", thread: "new", reply: "none", modelSelection: opus }, token);
  expect(repeat.receipts[0].threadId).toBe(first.receipts[0].threadId);
  expect(repeat.receipts[0].detail.startsWith("already sent")).toBe(true);
  expect(repeat.receipts[0].detail).toContain("Verification fixture · Claude Opus 5");
  expect((await profile(picked)).tasks).toHaveLength(before + 1);
  expect(await task(picked, first.receipts[0].threadId)).toMatchObject({ modelSelection: opus, followsBotModel: false });
}, 60_000);

it("recognises a repeat with the same picked model and new files as the same work", async () => {
  const chief = await newBot("Picked files chief");
  const helper = await newBot("Picked files helper");
  const folder = join((session.info as { dataDir: string }).dataDir, "workspaces", chief);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "first.txt"), "first");
  writeFileSync(join(folder, "second.txt"), "second");
  const token = await mint(chief, (await profile(chief)).threadId);
  const message = "Same picked brief with new files.";
  const first = await ok("POST", "/api/internal/coordinate-bots", { botIds: [helper], message, thread: "new", reply: "none", modelSelection: opus, files: ["first.txt"] }, token);
  expect(first.files).toContain("Passed first.txt to @Picked files helper");
  const repeat = await ok("POST", "/api/internal/coordinate-bots", { botIds: [helper], message, thread: "new", reply: "none", modelSelection: opus, files: ["second.txt"] }, token);
  expect(repeat.receipts[0].threadId).toBe(first.receipts[0].threadId);
  expect(repeat.receipts[0].detail.startsWith("already sent")).toBe(true);
  expect(repeat.files).toContain("Not passed to @Picked files helper: the same work is already with them and was not sent again, so these files did not go.");
}, 60_000);

// Claude offers low through max. ultra is a real effort level the live engine rejects.
const rejected = { ...opus, effort: "ultra" as const };
const grant = ["mcp__docs__read"];
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function client(info: { url: string }) {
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
  return { api, ok, profile, task, mint, newBot };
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

  it("keeps an explicit model selection on a fresh consult at the bot's Ask level", async () => {
    const { ok, profile, task, mint, newBot } = use();
    const chief = await newBot("Explicit consult chief");
    const helper = await newBot("Explicit consult helper");
    const chiefThread = (await profile(chief)).threadId as string;
    await ok("PATCH", `/api/bots/${helper}`, { approvalMode: "ask" });
    const codex = {
      instanceId: "codex",
      model: (await ok("GET", "/api/instances")).instances.find((entry: { instanceId: string }) => entry.instanceId === "codex").models.default as string,
    };
    expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, approvalMode: "ask" });
    const fresh = await ok("POST", "/api/internal/coordinate-bots", {
      botIds: [helper], message: "Which format should a new thread on this explicit Codex pick use?", thread: "new", consult: true, modelSelection: codex,
    }, await mint(chief, chiefThread));
    expect(await task(helper, fresh.receipts[0].threadId)).toMatchObject({
      modelSelection: codex, followsBotModel: false, approvalMode: "ask", alwaysAllow: [],
    });
    expect(await profile(helper)).toMatchObject({ approvalMode: "ask", modelSelection: sonnet });
    expect((await profile(helper)).newThreadModel).toBeUndefined();
  }, hostTimeout(60_000));
});

describe("a coordinate_bots model selection that cannot run on every recipient", () => {
  let fixture: VerificationServer;
  const use = () => client(fixture.info);
  const spare = { instanceId: "spare", model: "claude-opus-5" };

  beforeAll(async () => {
    fixture = await launchVerificationServer(
      { ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY },
      undefined, undefined, undefined, undefined, undefined, ["codex"], undefined, undefined,
      (config) => {
        config.instances.spare = {
          driver: "claudeAgent", displayName: "Spare Claude", enabled: false,
          config: { cli: fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url)) },
        };
      },
    );
  }, hostTimeout(90_000));
  afterAll(async () => { await fixture?.close(); });

  it("refuses a model whose engine cannot run, names the recipient, and opens no thread", async () => {
    const { api, profile, mint, newBot } = use();
    const chief = await newBot("Unusable chief");
    const helper = await newBot("Unusable helper");
    const before = (await profile(helper)).tasks.length;
    const refused = await api("POST", "/api/internal/coordinate-bots", {
      botIds: [helper], message: "Review on the spare engine.", thread: "new", reply: "none", modelSelection: spare,
    }, await mint(chief, (await profile(chief)).threadId));
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(String(refused.body.error)).toContain("Unusable helper");
    expect(String(refused.body.error)).toContain("can't run now");
    expect((await profile(helper)).tasks).toHaveLength(before);
  }, hostTimeout(60_000));

  it("refuses an explicit model whose own engine cannot run even when it equals the bot default", async () => {
    const { api, ok, profile, mint, newBot } = use();
    const chief = await newBot("Default unusable chief");
    const helper = await newBot("Default unusable helper");
    await ok("PATCH", `/api/bots/${helper}/tasks/${(await profile(helper)).threadId}`, { modelSelection: spare, updateBotDefault: true });
    expect(await profile(helper)).toMatchObject({ modelSelection: spare });
    const before = (await profile(helper)).tasks.length;
    const refused = await api("POST", "/api/internal/coordinate-bots", {
      botIds: [helper], message: "Review on its default spare engine.", thread: "new", reply: "none", modelSelection: spare,
    }, await mint(chief, (await profile(chief)).threadId));
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(String(refused.body.error)).toContain("Default unusable helper");
    expect(String(refused.body.error)).toContain("can't run now");
    expect((await profile(helper)).tasks).toHaveLength(before);
  }, hostTimeout(60_000));

  it("validates every recipient before opening any thread", async () => {
    const { api, ok, profile, mint, newBot } = use();
    const chief = await newBot("All or nothing chief");
    const good = await newBot("All or nothing good");
    const bad = await newBot("All or nothing bad");
    await ok("PATCH", `/api/bots/${bad}`, { approvalMode: "edits" });
    const codex = {
      instanceId: "codex",
      model: (await ok("GET", "/api/instances")).instances.find((entry: { instanceId: string }) => entry.instanceId === "codex").models.default as string,
    };
    const goodBefore = (await profile(good)).tasks.length, badBefore = (await profile(bad)).tasks.length;
    const refused = await api("POST", "/api/internal/coordinate-bots", {
      botIds: [good, bad], message: "Review on Codex for everyone.", thread: "new", reply: "none", modelSelection: codex,
    }, await mint(chief, (await profile(chief)).threadId));
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(String(refused.body.error)).toContain("All or nothing bad");
    expect((await profile(good)).tasks).toHaveLength(goodBefore);
    expect((await profile(bad)).tasks).toHaveLength(badBefore);
  }, hostTimeout(60_000));
});

describe("a picked hand-off across a restart", () => {
  it("keeps its picked model and recorded choice when the bot's default changes and the server restarts", async () => {
    const server = await launchRestartableServer({ env: { ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY } });
    try {
      const { ok, profile, task, mint, newBot } = client(server);
      const chief = await newBot("Restart chief");
      const helper = await newBot("Restart helper");
      const main = (await profile(helper)).threadId as string;
      const sent = await ok("POST", "/api/internal/coordinate-bots", {
        botIds: [helper], message: "Review the export on the picked model.", thread: "new", reply: "none", title: "Picked across restart", modelSelection: opus,
      }, await mint(chief, (await profile(chief)).threadId));
      const handed = sent.receipts[0].threadId as string;
      expect(await task(helper, handed)).toMatchObject({ modelSelection: opus, followsBotModel: false, openedBy: { pickedModel: opus } });

      await ok("PATCH", `/api/bots/${helper}/tasks/${main}`, { modelSelection: opus, updateBotDefault: true });
      expect(await profile(helper)).toMatchObject({ modelSelection: opus });
      await ok("PATCH", `/api/bots/${helper}/tasks/${main}`, { modelSelection: sonnet, updateBotDefault: true });
      expect(await profile(helper)).toMatchObject({ modelSelection: sonnet });

      await server.stop();
      await server.start();
      expect(await task(helper, handed)).toMatchObject({ modelSelection: opus, followsBotModel: false, openedBy: { pickedModel: opus } });
    } finally {
      await server.close();
    }
  }, hostTimeout(90_000));
});

describe("two requesters of the same picked hand-off", () => {
  it("answers separately when the picked models differ, and once when both picked the same model", async () => {
    const server = await launchRestartableServer({ scripted: true, env: { ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY } });
    try {
      const { ok, profile, newBot } = client(server);
      const tasksOf = async (botId: string) => (((await profile(botId)).tasks ?? []) as Array<{ threadId: string }>);
      const turns = () => {
        try {
          return readFileSync(`${server.planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { botId: string; model?: string; prompt?: unknown });
        } catch { return []; }
      };
      const threadMessages = async (threadId: string) =>
        (await ok("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as Array<{ roomRequest?: { phase?: string }; tool?: { name: string } }>;
      const allMessages = async (botId: string) => (await Promise.all((await tasksOf(botId)).map((task) => threadMessages(task.threadId).catch(() => [])))).flat();
      const notesFor = async (botId: string) => (await allMessages(botId)).filter((message) => message.tool?.name.startsWith("notice: Another teammate asked the same a moment ago")).length;
      const requestsFor = async (botId: string) => (await allMessages(botId)).filter((message) => message.roomRequest?.phase === "request").length;
      const ask = async (botId: string, text: string) => {
        const sent = await ok("POST", `/api/bots/${botId}/messages`, { text, threadId: (await profile(botId)).threadId });
        expect(sent.ok).toBe(true);
      };
      const opus = { instanceId: "claude", model: "claude-opus-5" };

      const one = await newBot("Reshare helper one");
      const first = await newBot("Reshare requester one");
      const second = await newBot("Reshare requester two");
      const message = "How long would restoring the production database from backup take?";
      const gate = join(server.dataDir, "picked-share-one-go");
      writeFileSync(server.planPath, JSON.stringify({
        [first]: { turns: [
          { steps: [{ arguments: { bot_ids: [one], message, thread: "new", consult: true, model_selection: sonnet, reason: "First scoped request" } }], reply: "Asked the helper." },
          { reply: "Heard back." },
        ] },
        [second]: { turns: [
          { steps: [{ arguments: { bot_ids: [one], message, thread: "new", consult: true, model_selection: opus, reason: "Second scoped request" } }], reply: "Asked the helper." },
          { reply: "Heard back." },
        ] },
        [one]: { reply: "Restoring takes about four hours.", gateFile: gate },
      }));
      const before = (await tasksOf(one)).length;
      await ask(first, "Ask the helper for the restore estimate.");
      await expect.poll(() => requestsFor(one), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      await ask(second, "Ask the helper for the restore estimate too.");
      await expect.poll(async () => (await tasksOf(one)).length, { timeout: 30_000 }).toBe(before + 2);
      await expect.poll(async () => (await requestsFor(one)) >= 2 || (await notesFor(one)) > 0, { timeout: 30_000 }).toBe(true);
      writeFileSync(gate, "go");
      await expect.poll(() => turns().filter((turn) => turn.botId === one).length, { timeout: 30_000 }).toBe(2);
      await expect.poll(() => turns().filter((turn) => turn.botId === first || turn.botId === second).length, { timeout: 30_000 }).toBe(4);
      const apart = turns().filter((turn) => turn.botId === one);
      expect(apart.map((turn) => turn.model).sort()).toEqual(["claude-opus-5", "claude-sonnet-5"]);
      for (const turn of apart) expect(JSON.stringify(turn.prompt)).toContain(message);
      expect(await notesFor(one)).toBe(0);

      const same = await newBot("Reshare helper two");
      const third = await newBot("Reshare requester three");
      const fourth = await newBot("Reshare requester four");
      const sameMessage = "How long would failing over to the standby database take?";
      const sameGate = join(server.dataDir, "picked-share-two-go");
      writeFileSync(server.planPath, JSON.stringify({
        [third]: { turns: [
          { steps: [{ arguments: { bot_ids: [same], message: sameMessage, thread: "new", consult: true, model_selection: opus, reason: "First same pick" } }], reply: "Asked the helper." },
          { reply: "Heard back." },
        ] },
        [fourth]: { turns: [
          { steps: [{ arguments: { bot_ids: [same], message: sameMessage, thread: "new", consult: true, model_selection: opus, reason: "Second same pick" } }], reply: "Asked the helper." },
          { reply: "Heard back." },
        ] },
        [same]: { reply: "Failover takes about ten minutes.", gateFile: sameGate },
      }));
      const beforeSame = (await tasksOf(same)).length;
      await ask(third, "Ask the helper for the failover estimate.");
      await expect.poll(() => requestsFor(same), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      await ask(fourth, "Ask the helper for the failover estimate too.");
      await expect.poll(async () => (await tasksOf(same)).length, { timeout: 30_000 }).toBe(beforeSame + 2);
      await expect.poll(() => notesFor(same), { timeout: 30_000 }).toBe(1);
      writeFileSync(sameGate, "go");
      await expect.poll(() => turns().filter((turn) => turn.botId === same).length, { timeout: 30_000 }).toBe(1);
      await expect.poll(() => turns().filter((turn) => turn.botId === third || turn.botId === fourth).length, { timeout: 30_000 }).toBe(4);
      const together = turns().filter((turn) => turn.botId === same);
      expect(together).toHaveLength(1);
      expect(together[0]).toMatchObject({ model: "claude-opus-5" });
      expect(JSON.stringify(together[0]!.prompt)).toContain(sameMessage);
      expect(await notesFor(same)).toBe(1);
    } finally {
      await server.close();
    }
  }, hostTimeout(120_000));

  it("does not share with a picked joiner when the first request had no model choice", async () => {
    const server = await launchRestartableServer({ scripted: true, env: { ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY } });
    try {
      const { ok, profile, newBot } = client(server);
      const tasksOf = async (botId: string) => (((await profile(botId)).tasks ?? []) as Array<{ threadId: string }>);
      const turns = () => {
        try {
          return readFileSync(`${server.planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { botId: string; model?: string; prompt?: unknown });
        } catch { return []; }
      };
      const threadMessages = async (threadId: string) =>
        (await ok("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as Array<{ roomRequest?: { phase?: string }; tool?: { name: string } }>;
      const allMessages = async (botId: string) => (await Promise.all((await tasksOf(botId)).map((task) => threadMessages(task.threadId).catch(() => [])))).flat();
      const notesFor = async (botId: string) => (await allMessages(botId)).filter((message) => message.tool?.name.startsWith("notice: Another teammate asked the same a moment ago")).length;
      const requestsFor = async (botId: string) => (await allMessages(botId)).filter((message) => message.roomRequest?.phase === "request").length;
      const ask = async (botId: string, text: string) => {
        const sent = await ok("POST", `/api/bots/${botId}/messages`, { text, threadId: (await profile(botId)).threadId });
        expect(sent.ok).toBe(true);
      };

      const helper = await newBot("Unpicked share helper");
      const first = await newBot("Unpicked share first");
      const second = await newBot("Unpicked share second");
      const message = "How long would migrating the object store to the new region take?";
      const gate = join(server.dataDir, "unpicked-share-go");
      writeFileSync(server.planPath, JSON.stringify({
        [first]: { turns: [
          { steps: [{ arguments: { bot_ids: [helper], message, thread: "new", consult: true, reason: "No model choice" } }], reply: "Asked the helper." },
          { reply: "Heard back." },
        ] },
        [second]: { turns: [
          { steps: [{ arguments: { bot_ids: [helper], message, thread: "new", consult: true, model_selection: sonnet, reason: "Picked the default model" } }], reply: "Asked the helper." },
          { reply: "Heard back." },
        ] },
        [helper]: { reply: "Migrating takes about two hours.", gateFile: gate },
      }));
      const before = (await tasksOf(helper)).length;
      await ask(first, "Ask the helper for the migration estimate.");
      await expect.poll(() => requestsFor(helper), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      await ask(second, "Ask the helper for the migration estimate too.");
      await expect.poll(async () => (await tasksOf(helper)).length, { timeout: 30_000 }).toBe(before + 2);
      await expect.poll(async () => (await requestsFor(helper)) >= 2 || (await notesFor(helper)) > 0, { timeout: 30_000 }).toBe(true);
      writeFileSync(gate, "go");
      await expect.poll(() => turns().filter((turn) => turn.botId === helper).length, { timeout: 30_000 }).toBe(2);
      await expect.poll(() => turns().filter((turn) => turn.botId === first || turn.botId === second).length, { timeout: 30_000 }).toBe(4);
      const worked = turns().filter((turn) => turn.botId === helper);
      expect(worked).toHaveLength(2);
      expect(worked.map((turn) => turn.model)).toEqual(["claude-sonnet-5", "claude-sonnet-5"]);
      for (const turn of worked) expect(JSON.stringify(turn.prompt)).toContain(message);
      expect(await notesFor(helper)).toBe(0);
    } finally {
      await server.close();
    }
  }, hostTimeout(120_000));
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
