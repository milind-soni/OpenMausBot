import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection, ProviderSnapshot } from "./contracts.ts";
import { Store, toWireTask, type BotRecord, type TaskRecord } from "./store.ts";
import { threadModelFallback, type ThreadEngine } from "./thread-model.ts";
import type { TeamSetupRequest } from "../shared/team-setup.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const opus: ModelSelection = { instanceId: "claude", model: "claude-opus-5" };
const codex: ModelSelection = { instanceId: "codex", model: "gpt-5-codex" };
const drivers: Record<string, string> = { claude: "claudeAgent", spare: "claudeAgent", codex: "codex" };
const open = () => new Store(() => sonnet, undefined, (instanceId) => drivers[instanceId]);
const ownModel = (store: Store, botId: string, threadId: string) => store.taskByThread(botId, threadId)?.modelSelection;
const runsOn = (store: Store, botId: string, threadId: string) => store.projectBotForTask(botId, threadId)!.modelSelection;

describe("threads follow their bot's model", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("a new thread has no model of its own and follows every change of its bot's model", async () => {
    const store = open();
    const bot = await store.createBot();
    const first = bot.threadId;
    const second = (await store.createTask(bot.id, "Second"))!;
    expect(ownModel(store, bot.id, first)).toBeUndefined();
    expect(ownModel(store, bot.id, second.threadId)).toBeUndefined();
    expect(runsOn(store, bot.id, second.threadId)).toEqual(sonnet);

    await store.patchBot(bot.id, { modelSelection: opus });
    expect(runsOn(store, bot.id, first)).toEqual(opus);
    expect(runsOn(store, bot.id, second.threadId)).toEqual(opus);
    store.applyModelDefault(bot.id, codex);
    expect(runsOn(store, bot.id, second.threadId)).toEqual(codex);
    await store.switchTaskModel(bot.id, first, sonnet, true, false);
    expect(ownModel(store, bot.id, first)).toBeUndefined();
    expect(runsOn(store, bot.id, second.threadId)).toEqual(sonnet);

    const reloaded = open();
    expect(ownModel(reloaded, bot.id, first)).toBeUndefined();
    expect(ownModel(reloaded, bot.id, second.threadId)).toBeUndefined();
    await reloaded.patchBot(bot.id, { modelSelection: opus });
    expect(runsOn(reloaded, bot.id, second.threadId)).toEqual(opus);
    expect(readRegistry(DATA_DIR).bots[0].tasks
      .every((task: TaskRecord) => !("modelSelection" in task))).toBe(true);
  });

  it("a person's pick in one thread survives every change of the bot's model", async () => {
    const store = open();
    const bot = await store.createBot();
    const picked = (await store.createTask(bot.id, "Picked"))!;
    const follower = (await store.createTask(bot.id, "Follower"))!;
    await store.switchTaskModel(bot.id, picked.threadId, codex, false, false);
    expect(ownModel(store, bot.id, picked.threadId)).toEqual(codex);

    await store.patchBot(bot.id, { modelSelection: opus });
    store.applyModelDefault(bot.id, { ...opus, effort: "high" });
    await store.switchTaskModel(bot.id, follower.threadId, sonnet, true, false);
    store.applyTeamSetup({ version: 1, requestId: "setup", botId: bot.id, threadId: bot.threadId, reason: "Requested", createdAt: 1,
      requesterRevision: "fixture", newTeams: [], operations: [{ action: "update", botId: bot.id, fields: { modelSelection: opus } }] } as TeamSetupRequest);
    expect(runsOn(store, bot.id, picked.threadId)).toEqual(codex);
    expect(runsOn(store, bot.id, follower.threadId)).toEqual(opus);
    expect(ownModel(open(), bot.id, picked.threadId)).toEqual(codex);
  });

  it("a reasoning level saved as the bot's default from a thread reaches its followers and new threads, not a thread with its own level", async () => {
    const store = open();
    const bot = await store.createBot();
    const picked = bot.threadId;
    const follower = (await store.createTask(bot.id, "Follower"))!;
    const own = (await store.createTask(bot.id, "Own level"))!;
    await store.switchTaskModel(bot.id, own.threadId, { ...sonnet, effort: "low" }, false, false);

    await store.switchTaskModel(bot.id, picked, { ...sonnet, effort: "high" }, true, false);
    expect(store.bot(bot.id)!.modelSelection).toEqual({ ...sonnet, effort: "high" });
    expect(ownModel(store, bot.id, picked)).toBeUndefined();
    expect(runsOn(store, bot.id, follower.threadId)).toEqual({ ...sonnet, effort: "high" });
    expect(runsOn(store, bot.id, own.threadId)).toEqual({ ...sonnet, effort: "low" });
    expect(runsOn(store, bot.id, (await store.createTask(bot.id, "Fresh"))!.threadId)).toEqual({ ...sonnet, effort: "high" });
    expect(open().bot(bot.id)!.modelSelection).toEqual({ ...sonnet, effort: "high" });
  });

  it("picking the bot's own model in a thread is following the bot", async () => {
    const store = open();
    const bot = await store.createBot();
    await store.switchTaskModel(bot.id, bot.threadId, codex, false, false);
    await store.switchTaskModel(bot.id, bot.threadId, sonnet, false, false);
    expect(ownModel(store, bot.id, bot.threadId)).toBeUndefined();
    await store.patchBot(bot.id, { modelSelection: opus });
    expect(runsOn(store, bot.id, bot.threadId)).toEqual(opus);
  });

  it("a thread opened from a thread with its own model starts on that model; one opened from a follower follows", async () => {
    const store = open();
    const bot = await store.createBot();
    const child = (await store.createTask(bot.id, "Child", false, undefined, undefined, undefined, codex))!;
    const fresh = (await store.createTask(bot.id, "Fresh", false))!;
    expect(ownModel(store, bot.id, child.threadId)).toEqual(codex);
    expect(ownModel(store, bot.id, fresh.threadId)).toBeUndefined();
    const same = (await store.createTask(bot.id, "Same", false, undefined, undefined, undefined, sonnet))!;
    expect(ownModel(store, bot.id, same.threadId)).toBeUndefined();
  });

  it("the one-time cleanup clears the copies older builds made and keeps a different model", async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    const task = (threadId: string, modelSelection?: ModelSelection): TaskRecord => ({
      threadId, title: threadId, createdAt: 1, updatedAt: 1, resumeCursors: {}, ...(modelSelection ? { modelSelection } : {}),
    });
    const bot = {
      id: "legacy", threadId: "copy", name: "Legacy", title: "", description: "", soul: "", notifications: true, color: "#000",
      unread: false, modelSelection: sonnet, resumeCursors: {}, createdAt: 1,
      tasks: [task("copy", { ...sonnet }), task("different", codex), task("other-effort", { ...sonnet, effort: "high" })],
    } as unknown as BotRecord;
    writeRegistry(DATA_DIR, { bots: [bot] });

    const store = open();
    expect(ownModel(store, "legacy", "copy")).toBeUndefined();
    expect(ownModel(store, "legacy", "different")).toEqual(codex);
    expect(ownModel(store, "legacy", "other-effort")).toEqual({ ...sonnet, effort: "high" });
    const saved = readRegistry(DATA_DIR).bots[0].tasks as TaskRecord[];
    expect(saved.map((entry) => entry.modelSelection)).toEqual([undefined, codex, { ...sonnet, effort: "high" }]);

    await store.patchBot("legacy", { modelSelection: codex });
    const again = open();
    expect(ownModel(again, "legacy", "different")).toEqual(codex);
    await again.patchBot("legacy", { modelSelection: opus });
    expect(runsOn(again, "legacy", "different")).toEqual(codex);
    expect(runsOn(again, "legacy", "copy")).toEqual(opus);
  });

  it("the cleanup waits for a bot list it can read", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, "bots.json"), "{ not json");
    open();
    const bot = {
      id: "legacy", threadId: "copy", name: "Legacy", title: "", description: "", soul: "", notifications: true, color: "#000",
      unread: false, modelSelection: sonnet, resumeCursors: {}, createdAt: 1,
      tasks: [{ threadId: "copy", title: "copy", createdAt: 1, updatedAt: 1, resumeCursors: {}, modelSelection: { ...sonnet } }],
    };
    writeRegistry(DATA_DIR, { bots: [bot] });
    expect(ownModel(open(), "legacy", "copy")).toBeUndefined();
  });

  it("followBotModel clears exactly the listed threads' own model, in one write, and keeps Full across engines (#2697)", async () => {
    const store = open();
    const bot = await store.createBot();
    const first = bot.threadId;
    await store.patchBot(bot.id, { modelSelection: codex });
    const full = (await store.createTask(bot.id, "Full on Claude"))!;
    const asks = (await store.createTask(bot.id, "Ask on Claude"))!;
    const same = (await store.createTask(bot.id, "Full on the same engine"))!;
    const untouched = (await store.createTask(bot.id, "Not listed"))!;
    await store.switchTaskModel(bot.id, full.threadId, sonnet, false, false, { approvalMode: "full", autoApprove: false, alwaysAllow: ["Bash"] });
    await store.switchTaskModel(bot.id, asks.threadId, sonnet, false, false, { approvalMode: "ask" });
    await store.switchTaskModel(bot.id, same.threadId, { ...codex, effort: "high" }, false, false, { approvalMode: "full" });
    await store.switchTaskModel(bot.id, untouched.threadId, opus, false, false);
    const resets: Array<[ModelSelection, ModelSelection]> = [];
    const moved = await store.followBotModel(bot.id, [full.threadId, asks.threadId, same.threadId, first], (from, to) => {
      resets.push([from, to]);
      return { rewound: true };
    });
    expect(moved.sort()).toEqual([full.threadId, asks.threadId, same.threadId].sort());
    expect(store.taskByThread(bot.id, full.threadId)).toMatchObject({ approvalMode: "full", alwaysAllow: ["Bash"], rewound: true });
    expect(store.taskByThread(bot.id, full.threadId)?.modelSelection).toBeUndefined();
    expect(store.taskByThread(bot.id, asks.threadId)).toMatchObject({ approvalMode: "ask" });
    expect(store.taskByThread(bot.id, same.threadId)).toMatchObject({ approvalMode: "full" });
    expect(ownModel(store, bot.id, untouched.threadId)).toEqual(opus);
    expect(resets.map(([, to]) => to)).toEqual([codex, codex, codex]);
    const reloaded = open();
    expect(ownModel(reloaded, bot.id, full.threadId)).toBeUndefined();
    expect(reloaded.taskByThread(bot.id, full.threadId)?.approvalMode).toBe("full");
    expect(ownModel(reloaded, bot.id, untouched.threadId)).toEqual(opus);
  });

  it("a following thread keeps its Full access when the bot moves to another engine that runs it (#2697)", async () => {
    const store = open();
    const bot = await store.createBot();
    const full = (await store.createTask(bot.id, "Full"))!;
    await store.patchTask(bot.id, full.threadId, { approvalMode: "full", autoApprove: false, alwaysAllow: ["Bash"] });
    await store.patchBot(bot.id, { modelSelection: opus });
    expect(store.taskByThread(bot.id, full.threadId)).toMatchObject({ approvalMode: "full", alwaysAllow: ["Bash"] });
    await store.patchBot(bot.id, { modelSelection: codex });
    expect(store.taskByThread(bot.id, full.threadId)).toMatchObject({ approvalMode: "full", alwaysAllow: ["Bash"] });
    expect(open().taskByThread(bot.id, full.threadId)?.approvalMode).toBe("full");

    const other = (await store.createTask(bot.id, "Full again"))!;
    await store.patchTask(bot.id, other.threadId, { approvalMode: "full", autoApprove: false });
    store.applyModelDefault(bot.id, sonnet);
    expect(store.taskByThread(bot.id, other.threadId)?.approvalMode).toBe("full");
  });

  it("the wire carries the model a thread runs on and whether it follows the bot", async () => {
    const store = open();
    const bot = await store.createBot();
    const first = bot.threadId;
    const picked = (await store.createTask(bot.id, "Picked"))!;
    await store.switchTaskModel(bot.id, picked.threadId, codex, false, false);
    const tasks = store.tasks(bot.id);
    const follower = tasks.find((task) => task.threadId === first)!;
    expect(toWireTask(follower, sonnet)).toMatchObject({ modelSelection: sonnet, followsBotModel: true });
    expect(toWireTask(tasks.find((task) => task.threadId === picked.threadId)!, sonnet)).toMatchObject({ modelSelection: codex, followsBotModel: false });
  });
});

describe("threadModelFallback", () => {
  const snapshot = (overrides: Partial<ProviderSnapshot> = {}): ProviderSnapshot => ({ state: "available", authenticated: true, ...overrides });
  const engine = (instanceId: string, overrides: Partial<ThreadEngine> = {}): ThreadEngine => ({
    instanceId, driverKind: drivers[instanceId] ?? "claudeAgent", enabled: true, snapshot: snapshot(),
    models: { default: "claude-sonnet-5", options: [{ id: "claude-sonnet-5", label: "Sonnet" }, { id: "claude-opus-5", label: "Opus" }, { id: "gpt-5-codex", label: "Codex" }] },
    ...overrides,
  });
  const spare: ModelSelection = { instanceId: "spare", model: "claude-opus-5" };
  const engines = (overrides: Record<string, ThreadEngine | undefined>) => (instanceId: string) =>
    Object.hasOwn(overrides, instanceId) ? overrides[instanceId] : engine(instanceId);

  it("runs a model that can run as picked", () => {
    expect(threadModelFallback(spare, sonnet, engines({}))).toBeNull();
  });

  it("gives way when the engine is gone, disabled, unavailable, or not allowed", () => {
    expect(threadModelFallback(spare, sonnet, engines({ spare: undefined }))).toBe("unavailable");
    expect(threadModelFallback(spare, sonnet, engines({ spare: engine("spare", { enabled: false }) }))).toBe("unavailable");
    expect(threadModelFallback(spare, sonnet, engines({ spare: engine("spare", { snapshot: { state: "unavailable", reason: "missing" } }) }))).toBe("unavailable");
    expect(threadModelFallback(spare, sonnet, engines({}), { refusal: (instance) => instance.instanceId === "spare" ? "not allowed" : undefined })).toBe("unavailable");
    expect(threadModelFallback(spare, sonnet, engines({}), { allows: (selection) => selection.instanceId !== "spare" })).toBe("unavailable");
  });

  it("runs a model its engine's catalog does not list as picked: IDs are free-form", () => {
    expect(threadModelFallback({ ...spare, model: "claude-sonnet-4-6[1m]" }, sonnet, engines({}))).toBeNull();
    expect(threadModelFallback({ ...spare, variant: "low" }, sonnet, engines({}))).toBeNull();
  });

  it("gives way to a signed-out engine only when the bot's model is on another engine that can run", () => {
    const signedOut = engine("spare", { snapshot: snapshot({ authenticated: false }) });
    expect(threadModelFallback(spare, sonnet, engines({ spare: signedOut }))).toBe("signed-out");
    const claudeOut = engine("claude", { snapshot: snapshot({ authenticated: false }) });
    expect(threadModelFallback(opus, sonnet, engines({ claude: claudeOut }))).toBeNull();
    expect(threadModelFallback(spare, sonnet, engines({ spare: signedOut, claude: claudeOut }))).toBeNull();
    expect(threadModelFallback(spare, sonnet, engines({ spare: signedOut, claude: undefined }))).toBeNull();
    expect(threadModelFallback(spare, sonnet, engines({ spare: signedOut, claude: engine("claude", { enabled: false }) }))).toBeNull();
    expect(threadModelFallback(spare, sonnet, engines({ spare: { ...signedOut, access: "custom" } }))).toBeNull();
  });

  it("keeps inherited personal threads unchanged and honors an explicit caller-available personal model", () => {
    const personal = { instanceId: "litellm", model: "musixmatch/kimi" };
    const personalized = engine("litellm", { driverKind: "openai-compat", models: { default: "", options: [{ id: "musixmatch/kimi", label: "Kimi" }] } });
    expect(threadModelFallback(personal, personal, engines({ litellm: undefined }))).toBeNull();
    expect(threadModelFallback(personal, sonnet, engines({ litellm: personalized }))).toBeNull();
    expect(threadModelFallback(personal, sonnet, engines({ litellm: engine("litellm", { snapshot: { state: "unavailable" } }) }))).toBe("unavailable");
  });

  it("never gives way to the same model", () => {
    expect(threadModelFallback(sonnet, sonnet, engines({ claude: undefined }))).toBeNull();
  });
});

describe("the cleanup marker", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("is written once the bots are saved", async () => {
    await open().createBot();
    expect(existsSync(join(DATA_DIR, "thread-model-copies-cleared"))).toBe(true);
  });
});
