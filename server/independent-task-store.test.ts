import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { approvalModeFor } from "../shared/approval-mode.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { isProjectEmoji, Store, type BotRecord, type GroupRecord, type TaskPatch } from "./store.ts";
import { ensureTaskWorkspace } from "./workspace.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "default" });
const savedBots = (): BotRecord[] => readRegistry(DATA_DIR).bots;
const savedGroups = (): GroupRecord[] => readRegistry(DATA_DIR).rooms;

describe("independent bot task state", () => {
  // The shared Vitest setup gives this file its own disposable home.
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("keeps a bot's room turns per room thread, so ending one leaves the others running", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    store.setActivity(bot.id, "working", "room-a");
    store.setActivity(bot.id, "working", "room-b");
    expect(store.roomActivities.busyThreads(bot.id).sort()).toEqual(["room-a", "room-b"]);
    expect(store.busyForRoomThread(bot.id, "room-c")).toBe(false);
    expect(store.busyForRoomThread(bot.id, "room-a")).toBe(true);
    store.setActivity(bot.id, "idle", "room-a");
    expect(bot).toMatchObject({ activity: "working", busy: true });
    expect(store.roomActivities.of(bot.id, "room-a")).toEqual({ activity: "idle", busy: false });
    store.setActivity(bot.id, "waiting-on-you", "room-b");
    expect(store.roomActivities.of(bot.id, "room-b")).toEqual({ activity: "waiting-on-you", busy: true });
    store.setActivity(bot.id, "idle", "room-b");
    expect(bot).toMatchObject({ activity: "idle", busy: false });
    store.setTaskActivity(bot.id, bot.threadId, "working");
    expect(store.busyForRoomThread(bot.id, "room-c")).toBe(true);
  });

  it("applies an explicit bot-wide approval mode without changing history or provider choices", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const other = await store.createBot({}, { seedMessages: false });
    await store.patchBot(other.id, { approvalMode: "ask", autoApprove: false });
    const first = bot.threadId;
    store.appendMessage(first, { role: "user", kind: "text", text: "Keep this conversation" });
    const archived = (await store.createTask(bot.id, "Archived"))!;
    store.patchTask(bot.id, archived.threadId, { archivedAt: Date.now(), modelSelection: { instanceId: "codex", model: "different" } });
    store.setResumeCursor(bot.id, "codex", "keep-session", archived.threadId);
    const history = store.messagesFor(first);
    await store.setAllThreadApprovalMode(bot.id, "full");
    expect(store.tasks(bot.id).every(task => task.approvalMode === "full")).toBe(true);
    const restarted = new Store(selection);
    expect(restarted.bot(bot.id)?.approvalMode).toBe("full");
    expect(restarted.tasks(bot.id).every(task => task.approvalMode === "full")).toBe(true);
    expect(restarted.taskByThread(bot.id, archived.threadId)).toMatchObject({
      archivedAt: archived.archivedAt, modelSelection: { instanceId: "codex", model: "different" }, resumeCursors: { codex: "keep-session" },
    });
    expect(restarted.messagesFor(first)).toEqual(history);
    expect((await restarted.createTask(bot.id))?.approvalMode).toBe("full");
    expect(approvalModeFor(restarted.bot(other.id)!)).toBe("ask");
    await restarted.setAllThreadApprovalMode(bot.id, "ask");
    expect(new Store(selection).tasks(bot.id).every(task => task.approvalMode === "ask")).toBe(true);
  });

  it("keeps a bot's saved grants through Full access, so going back to Ask does not ask for each again", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const grants = ["provider-tool:claude:linear:list_issues:0123456789abcdef", "provider-tool:claude:notes:get_note:fedcba9876543210"];
    await store.patchBot(bot.id, { approvalMode: "ask", autoApprove: false, alwaysAllow: grants });
    const first = bot.threadId;
    store.patchTask(bot.id, first, { alwaysAllow: grants });
    const sibling = (await store.createTask(bot.id, "Sibling"))!;
    store.patchTask(bot.id, sibling.threadId, { alwaysAllow: [grants[0]!] });

    await store.setAllThreadApprovalMode(bot.id, "full");
    expect(approvalModeFor(store.bot(bot.id)!)).toBe("full");
    expect(store.bot(bot.id)?.alwaysAllow, "unused at Full access, but still saved").toEqual(grants);
    expect(savedBots().find((saved) => saved.id === bot.id)?.alwaysAllow).toEqual(grants);

    const restarted = new Store(selection);
    await restarted.setAllThreadApprovalMode(bot.id, "ask");
    expect(approvalModeFor(restarted.bot(bot.id)!)).toBe("ask");
    expect(restarted.bot(bot.id)?.alwaysAllow).toEqual(grants);
    expect(restarted.projectBotForTask(bot.id, first)?.alwaysAllow).toEqual(grants);
    expect(restarted.projectBotForTask(bot.id, sibling.threadId)?.alwaysAllow, "each thread keeps its own list, no wider than before").toEqual([grants[0]]);
    expect(new Store(selection).bot(bot.id)?.alwaysAllow).toEqual(grants);
  });

  it("refreshes one thread's permissions from the bot default and leaves the rest", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    await store.patchBot(bot.id, { approvalMode: "ask", autoApprove: false });
    const first = bot.threadId;
    store.patchTask(bot.id, first, { approvalMode: "ask", autoApprove: false, alwaysAllow: ["Read"] });
    const model = store.projectBotForTask(bot.id, first)?.modelSelection;
    store.appendMessage(first, { role: "user", kind: "text", text: "Keep this conversation" });
    const history = store.messagesFor(first);
    const sibling = (await store.createTask(bot.id, "Sibling", false))!;
    await store.patchBot(bot.id, { approvalMode: "auto", autoApprove: true, alwaysAllow: ["Read", "Bash"] });
    expect(store.taskByThread(bot.id, first)).toMatchObject({ approvalMode: "ask", autoApprove: false, alwaysAllow: ["Read"] });
    expect(store.projectBotForTask(bot.id, first)?.modelSelection).toEqual(model);
    expect(store.taskByThread(bot.id, sibling.threadId)).toMatchObject({ approvalMode: "ask", alwaysAllow: [] });

    const refreshed = await store.refreshTaskPermissions(bot.id, first);
    expect(refreshed).toMatchObject({ approvalMode: "auto", autoApprove: true, alwaysAllow: ["Read", "Bash"] });
    expect(store.projectBotForTask(bot.id, first)?.modelSelection).toEqual(model);
    expect(store.taskByThread(bot.id, sibling.threadId)).toMatchObject({ approvalMode: "ask", autoApprove: false, alwaysAllow: [] });
    expect(store.bot(bot.id)).toMatchObject({ approvalMode: "auto", autoApprove: true, alwaysAllow: ["Read", "Bash"] });
    expect(store.messagesFor(first)).toEqual(history);
    await expect(store.refreshTaskPermissions(bot.id, "missing")).resolves.toBeNull();

    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, first)).toMatchObject({ approvalMode: "auto", autoApprove: true, alwaysAllow: ["Read", "Bash"] });
    expect(reloaded.taskByThread(bot.id, sibling.threadId)).toMatchObject({ approvalMode: "ask", alwaysAllow: [] });
    expect(reloaded.messagesFor(first)).toEqual(history);

    reloaded.patchBot(bot.id, {
      approvalMode: "full",
      approvalGrant: { requestId: "grant-1", mode: "full", phase: "prepared", threadId: first, threadOnly: true, refreshPermissions: true },
    });
    expect(approvalModeFor(reloaded.bot(bot.id)!)).toBe("ask");
    const caughtUp = await reloaded.refreshTaskPermissions(bot.id, sibling.threadId);
    expect(caughtUp).toMatchObject({ approvalMode: "full", autoApprove: false, alwaysAllow: ["Read", "Bash"] });
    expect(reloaded.taskByThread(bot.id, first)?.approvalMode).toBe("auto");
    expect(reloaded.bot(bot.id)?.approvalMode).toBe("full");
  });

  it("does not partially elevate any thread when saving the all-threads change fails", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    await store.patchBot(bot.id, { approvalMode: "ask", autoApprove: false });
    await store.createTask(bot.id, "Second thread");
    const before = JSON.stringify(bot);
    const save = vi.spyOn(store as unknown as { saveBotsAsync(): Promise<void> }, "saveBotsAsync").mockRejectedValue(new Error("fixture disk full"));
    try {
      await expect(store.setAllThreadApprovalMode(bot.id, "full")).rejects.toThrow("Couldn't save the approval mode for all threads");
      expect(JSON.stringify(bot)).toBe(before);
      const restarted = new Store(selection);
      expect(restarted.tasks(bot.id).every(task => approvalModeFor(restarted.projectBotForTask(bot.id, task.threadId)!) === "ask")).toBe(true);
    } finally { save.mockRestore(); }
  });

  it("does not let a hidden routine execution hold the bot unread", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const visible = bot.threadId;
    const execution = (await store.createTask(bot.id, "Execution", false))!;
    store.patchTask(bot.id, execution.threadId, { routineRunId: "run-1", unread: true });
    expect(store.taskByThread(bot.id, execution.threadId)).toMatchObject({ routineRunId: "run-1", unread: false });
    expect(store.taskByThread(bot.id, visible)?.unread).toBe(false);
    expect(bot.unread).toBe(false);

    store.patchTask(bot.id, execution.threadId, { routineRunId: undefined, unread: true });
    expect(store.taskByThread(bot.id, execution.threadId)?.routineRunId).toBeUndefined();
    expect(store.taskByThread(bot.id, execution.threadId)?.unread).toBe(true);
    expect(bot.unread).toBe(true);
  });

  it("heals a saved hidden routine execution that was left unread", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const execution = (await store.createTask(bot.id, "Execution", false))!;
    store.patchTask(bot.id, execution.threadId, { routineRunId: "run-1" });
    const raw = savedBots();
    const saved = raw.find((row) => row.id === bot.id)!;
    const hidden = saved.tasks!.find((task) => task.threadId === execution.threadId)!;
    hidden.unread = true;
    saved.unread = true;
    writeRegistry(DATA_DIR, { bots: raw });
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, execution.threadId)).toMatchObject({ routineRunId: "run-1", unread: false });
    expect(reloaded.bot(bot.id)?.unread).toBe(false);
    const persisted = savedBots().find((row) => row.id === bot.id)!;
    expect(persisted.unread).toBe(false);
    expect(persisted.tasks!.find((task) => task.threadId === execution.threadId)?.unread).toBe(false);
  });

  it("persists routine execution identity without sharing context or approval settings", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const first = (await store.createTask(bot.id, "First run", false))!;
    const second = (await store.createTask(bot.id, "Second run", false))!;
    store.patchTask(bot.id, first.threadId, { routineRunId: "run-1" });
    store.patchTask(bot.id, second.threadId, { routineRunId: "run-2" });
    store.setResumeCursor(bot.id, "claude", "first-session", first.threadId);
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, first.threadId)).toMatchObject({ routineRunId: "run-1", resumeCursors: { claude: "first-session" } });
    expect(reloaded.taskByThread(bot.id, second.threadId)).toMatchObject({ routineRunId: "run-2", resumeCursors: {}, approvalMode: "full", autoApprove: false });
    await reloaded.patchTask(bot.id, first.threadId, { routineRunId: undefined });
    expect(new Store(selection).taskByThread(bot.id, first.threadId)?.routineRunId).toBeUndefined();
  });

  it("never silently switches into an internal run when deleting a visible task", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const original = bot.threadId;
    const results = (await store.createTask(bot.id, "Results"))!;
    const execution = (await store.createTask(bot.id, "Execution", false))!;
    store.patchTask(bot.id, execution.threadId, { routineRunId: "run-1" });
    expect((await store.deleteTask(bot.id, results.threadId))?.threadId).toBe(original);
    expect(await store.deleteTask(bot.id, original)).not.toBeNull();
    expect(bot.threadId).not.toBe(execution.threadId);
    expect(store.activeTask(bot.id)?.routineRunId).toBeUndefined();
    expect(store.tasks(bot.id).filter((task) => !task.routineRunId)).toHaveLength(1);
    expect(new Store(selection).bot(bot.id)?.threadId).toBe(bot.threadId);
  });

  it("leaves an opened internal run when a different visible task is deleted", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const original = bot.threadId;
    const results = (await store.createTask(bot.id, "Results", false))!;
    const execution = (await store.createTask(bot.id, "Execution", false))!;
    store.patchTask(bot.id, execution.threadId, { routineRunId: "run-1" });
    store.switchTask(bot.id, execution.threadId);

    expect((await store.deleteTask(bot.id, results.threadId))?.threadId).toBe(original);
    expect(store.activeTask(bot.id)?.routineRunId).toBeUndefined();
    expect(store.taskByThread(bot.id, execution.threadId)?.routineRunId).toBe("run-1");
    expect(new Store(selection).bot(bot.id)?.threadId).toBe(original);
  });

  it("caps new task titles before persistence and preserves the blank-title fallback", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const task = (await store.createTask(bot.id, `  ${"t".repeat(120)}  `))!;
    expect(task.title).toBe("t".repeat(80));
    expect(new Store(selection).taskByThread(bot.id, task.threadId)?.title).toBe(task.title);
    expect((await store.createTask(bot.id, "  "))?.title).toBe("New thread");
  });

  it("retains generated and user-selected project files when conversations are deleted", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const first = ensureTaskWorkspace(bot.id, bot.threadId);
    const secondTask = (await store.createTask(bot.id))!;
    const second = ensureTaskWorkspace(bot.id, secondTask.threadId);
    const chosen = join(DATA_DIR, "user-selected-project");
    mkdirSync(chosen);
    for (const folder of [first, second, chosen]) writeFileSync(join(folder, "result.txt"), "Keep my project");
    store.patchBot(bot.id, { cwd: chosen });
    expect(await store.deleteTask(bot.id, secondTask.threadId)).not.toBeNull();
    expect(existsSync(join(second, "result.txt"))).toBe(true);
    expect(await store.deleteBot(bot.id)).toBe(true);
    for (const folder of [first, second, chosen]) expect(readFileSync(join(folder, "result.txt"), "utf8")).toBe("Keep my project");
  });

  it("keeps own models, approvals, cursor, rewind and pin snapshots across navigation, deletion and reload; other threads follow the bot's model", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const first = bot.threadId;
    store.patchTask(bot.id, first, {
      modelSelection: { instanceId: "codex", model: "first", effort: "high" },
      approvalMode: "auto",
      autoApprove: true,
      alwaysAllow: ["Bash:git"],
      rewound: true,
      pinnedMessageId: "first-pin",
    });
    store.setResumeCursor(bot.id, "codex", { session: "first-session" }, first);
    store.appendMessage(first, { role: "user", kind: "text", text: "First conversation" });
    await store.patchBot(bot.id, {
      modelSelection: { instanceId: "claude", model: "second-default" },
      approvalMode: "ask",
      alwaysAllow: ["Read"],
    });
    const second = (await store.createTask(bot.id))!;
    expect(second).toMatchObject({
      approvalMode: "ask",
      alwaysAllow: ["Read"],
      resumeCursors: {},
    });
    expect(second.modelSelection).toBeUndefined();
    expect(store.projectBotForTask(bot.id, second.threadId)?.modelSelection).toEqual({ instanceId: "claude", model: "second-default" });
    expect(bot.rewound).toBeUndefined();
    expect(bot.pinnedMessageId).toBeUndefined();
    store.setResumeCursor(bot.id, "claude", "second-session");
    store.patchTask(bot.id, second.threadId, { pinnedMessageId: "second-pin" });
    await store.patchBot(bot.id, { modelSelection: selection(), alwaysAllow: ["Other"] });
    const detached = (await store.createTask(bot.id, "Background", false))!;
    expect(bot.threadId).toBe(second.threadId);

    store.switchTask(bot.id, first);
    expect(bot).toMatchObject({
      modelSelection: selection(),
      resumeCursors: { codex: { session: "first-session" } },
      rewound: true,
      pinnedMessageId: "first-pin",
    });
    expect(store.projectBotForTask(bot.id, first)).toMatchObject({
      modelSelection: { instanceId: "codex", model: "first", effort: "high" },
      approvalMode: "auto",
      alwaysAllow: ["Bash:git"],
    });
    expect(store.projectBotForTask(bot.id, second.threadId)).toMatchObject({
      modelSelection: selection(),
      alwaysAllow: ["Read"],
    });
    await store.deleteTask(bot.id, detached.threadId);
    await store.deleteTask(bot.id, first);
    expect(bot).toMatchObject({ threadId: second.threadId, pinnedMessageId: "second-pin", resumeCursors: { claude: "second-session" } });
    expect(bot.rewound).toBeUndefined();
    const reloaded = new Store(selection);
    expect(reloaded.projectBotForTask(bot.id, second.threadId)).toMatchObject({
      modelSelection: selection(),
      approvalMode: "ask",
      alwaysAllow: ["Read"],
      resumeCursors: { claude: "second-session" },
      pinnedMessageId: "second-pin",
    });
    expect(reloaded.bot(bot.id)?.modelSelection).toEqual(selection());
  });

  it("projects cloned dispatch settings and permits only constrained task fields", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    const task = store.activeTask(bot.id)!;
    const modelSelection: ModelSelection = { instanceId: "codex", model: "task" };
    const alwaysAllow = ["Read"];
    store.patchTask(bot.id, task.threadId, {
      modelSelection, alwaysAllow, resumeCursors: { codex: { session: "original" } },
      threadId: "replacement", activity: "working", busy: true,
    } as TaskPatch);
    modelSelection.model = "caller-mutated";
    alwaysAllow.push("Bash");
    expect(task.modelSelection?.model).toBe("task");
    expect(task.alwaysAllow).toEqual(["Read"]);
    expect(task.threadId).toBe(bot.threadId);
    expect(task.busy).toBe(false);
    const projected = store.projectBotForTask(bot.id, task.threadId)!;
    projected.modelSelection.model = "snapshot-mutated";
    projected.alwaysAllow!.push("Write");
    (projected.resumeCursors.codex as { session: string }).session = "snapshot-mutated";
    expect(task.modelSelection?.model).toBe("task");
    expect(task.alwaysAllow).toEqual(["Read"]);
    expect(task.resumeCursors).toEqual({ codex: { session: "original" } });
    expect(store.projectBotForTask(bot.id, "missing")).toBeNull();
    await expect(store.patchTask(bot.id, "missing", { unread: true })).resolves.toBeNull();
  });

  it("aggregates independent task activity without persisting it or clearing another task", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    const first = bot.threadId;
    const second = (await store.createTask(bot.id, undefined, false))!;
    const seen: string[] = [];
    store.onChange((change) => seen.push(change.type));
    store.setTaskActivity(bot.id, first, "working");
    const firstTurnStarted = store.tasks(bot.id).find((task) => task.threadId === first)?.turnStartedAt;
    expect(firstTurnStarted).toBeGreaterThan(0);
    store.setTaskActivity(bot.id, second.threadId, "waiting-on-you");
    const secondTurnStarted = store.tasks(bot.id).find((task) => task.threadId === second.threadId)?.turnStartedAt;
    expect(secondTurnStarted).toBeGreaterThan(0);
    store.setTaskActivity(bot.id, second.threadId, "waiting-on-you");
    expect(store.tasks(bot.id).find((task) => task.threadId === second.threadId)?.turnStartedAt).toBe(secondTurnStarted);
    expect(seen).toEqual(["bot", "bot"]);
    expect(bot).toMatchObject({ activity: "waiting-on-you", busy: true });
    store.setActivity(bot.id, "working");
    store.setActivity(bot.id, "idle");
    expect(bot).toMatchObject({ activity: "waiting-on-you", busy: true });
    store.setTaskActivity(bot.id, first, "idle");
    expect(store.tasks(bot.id).find((task) => task.threadId === first)?.turnStartedAt).toBeUndefined();
    expect(bot.busy).toBe(true);
    expect(store.projectBotForTask(bot.id, first)).toMatchObject({ activity: "idle", busy: false });
    store.switchTask(bot.id, second.threadId);
    await store.patchBot(bot.id, { name: "Saved while working" });
    expect(savedBots()[0]).not.toHaveProperty("busy");
    expect(savedBots()[0]).not.toHaveProperty("activity");
    for (const task of savedBots()[0]!.tasks!) {
      expect(task).not.toHaveProperty("busy");
      expect(task).not.toHaveProperty("activity");
      expect(task).not.toHaveProperty("turnStartedAt");
    }
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)).toMatchObject({ activity: "idle", busy: false });
    expect(reloaded.tasks(bot.id).every((task) => task.activity === "idle" && !task.busy && task.turnStartedAt === undefined)).toBe(true);
    await store.deleteTask(bot.id, second.threadId);
    expect(bot).toMatchObject({ activity: "idle", busy: false });
  });

  it("stamps a group's busy member turn without persisting it", async () => {
    const store = new Store(selection);
    const lead = await store.createBot({}, { seedMessages: false });
    const other = await store.createBot({}, { seedMessages: false });
    const group = await store.createGroup("Timer group", [lead.id, other.id], false);
    expect(group.busyBotId).toBeNull();
    expect(group.turnStartedAt).toBeUndefined();
    await store.patchGroup(group.id, { unread: true });
    expect(group.turnStartedAt).toBeUndefined();
    await store.patchGroup(group.id, { busyBotId: lead.id });
    const started = group.turnStartedAt!;
    expect(started).toBeGreaterThan(0);
    await store.patchGroup(group.id, { bulletin: "changed" });
    await store.patchGroup(group.id, { busyBotId: lead.id });
    expect(group.turnStartedAt).toBe(started);
    await new Promise((done) => setTimeout(done, 3));
    await store.patchGroup(group.id, { busyBotId: other.id });
    expect(group.turnStartedAt!).toBeGreaterThan(started);
    await store.patchGroup(group.id, { busyBotId: null });
    expect(group.turnStartedAt).toBeUndefined();
    const saved = savedGroups().find((row) => row.id === group.id)!;
    expect(saved).not.toHaveProperty("busyBotId");
    expect(saved).not.toHaveProperty("turnStartedAt");
    const reloaded = new Store(selection);
    const restored = reloaded.group(group.id)!;
    expect(restored.busyBotId).toBeNull();
    expect(restored.turnStartedAt).toBeUndefined();
  });

  it("keeps background unread after reading the selected task, including across restart", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    const first = bot.threadId;
    const second = (await store.createTask(bot.id, undefined, false))!;
    store.patchTask(bot.id, first, { unread: true });
    store.patchTask(bot.id, second.threadId, { unread: true });
    await store.patchBot(bot.id, { unread: false });
    expect(store.taskByThread(bot.id, first)?.unread).toBe(false);
    expect(second.unread).toBe(true);
    expect(bot.unread).toBe(true);
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.unread).toBe(true);
    reloaded.switchTask(bot.id, second.threadId);
    await reloaded.patchBot(bot.id, { unread: false });
    expect(reloaded.bot(bot.id)?.unread).toBe(false);
  });

  it("migrates legacy model, cursor, pin and unread without losing transcripts or stale active pointers", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    const first = bot.threadId;
    store.appendMessage(first, { role: "user", kind: "text", text: "Original conversation" });
    const second = (await store.createTask(bot.id))!;
    store.appendMessage(second.threadId, { role: "user", kind: "text", text: "Second conversation" });
    const legacy = savedBots();
    const raw = legacy[0]!;
    raw.threadId = first;
    raw.tasks = raw.tasks!.filter((task) => task.threadId !== first);
    delete raw.tasks[0]!.modelSelection;
    raw.tasks[0]!.activity = "working";
    raw.tasks[0]!.busy = true;
    raw.modelSelection = { instanceId: "legacy-engine", model: "legacy-model" };
    raw.resumeCursors = { "legacy-engine": "old-session" };
    raw.rewound = true;
    raw.pinnedMessageId = "legacy-pin";
    raw.unread = true;
    writeRegistry(DATA_DIR, { bots: legacy });
    const migrated = new Store(selection);
    expect(migrated.tasks(bot.id)).toHaveLength(2);
    expect(migrated.projectBotForTask(bot.id, first)).toMatchObject({
      modelSelection: raw.modelSelection,
      resumeCursors: { "legacy-engine": "old-session" },
      rewound: true,
      pinnedMessageId: "legacy-pin",
      unread: true,
    });
    expect(migrated.taskByThread(bot.id, second.threadId)).toMatchObject({ activity: "idle", busy: false });
    expect(migrated.projectBotForTask(bot.id, second.threadId)?.modelSelection).toEqual(raw.modelSelection);
    expect(migrated.messagesFor(first).at(-1)?.text).toBe("Original conversation");
    expect(migrated.messagesFor(second.threadId).at(-1)?.text).toBe("Second conversation");
    expect(savedBots()[0]!.tasks).toHaveLength(2);
    expect(savedBots()[0]!.tasks!.every((task) => task.modelSelection === undefined)).toBe(true);
  });

  it("revokes elevated task snapshots along with a stale bot elevation grant", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    await store.patchBot(bot.id, { approvalMode: "full", autoApprove: true });
    const task = (await store.createTask(bot.id))!;
    expect(approvalModeFor(store.projectBotForTask(bot.id, task.threadId)!)).toBe("full");
    store.patchBot(bot.id, {
      approvalGrant: { requestId: "uncommitted", mode: "full", phase: "prepared" },
    });
    expect(approvalModeFor(store.projectBotForTask(bot.id, task.threadId)!)).toBe("ask");
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, task.threadId)).toMatchObject({ approvalMode: "ask", autoApprove: false });
    expect(approvalModeFor(reloaded.projectBotForTask(bot.id, task.threadId)!)).toBe("ask");
  });

  it("groups threads in folders without changing models or running state", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    const legacyThread = bot.threadId;
    expect(bot.projects ?? []).toEqual([]);
    const project = store.createProject(bot.id, "  Website  ")!;
    const other = store.createProject(bot.id, "Research")!;
    const task = (await store.createTask(bot.id, "Landing page", true, project.id))!;
    expect(task).toMatchObject({ projectId: project.id });
    expect(store.projectBotForTask(bot.id, task.threadId)?.modelSelection).toEqual(selection());
    store.patchTask(bot.id, task.threadId, { modelSelection: { instanceId: "codex", model: "thread-specific" } });
    store.setResumeCursor(bot.id, "codex", "project-session", task.threadId);
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: "Keep this conversation" });
    store.pinTaskCwd(bot.id, task.threadId, "/task-specific-folder");
    store.setTaskActivity(bot.id, task.threadId, "working");
    const running = store.projectBotForTask(bot.id, task.threadId)!;
    store.patchProject(bot.id, project.id, { name: "Site" });
    store.patchTask(bot.id, task.threadId, { projectId: other.id });
    expect(task).toMatchObject({ projectId: other.id, modelSelection: running.modelSelection, busy: true, resumeCursors: { codex: "project-session" }, cwd: null });
    const next = (await store.createTask(bot.id, "Next project thread", false, project.id))!;
    expect(next.modelSelection).toBeUndefined();
    expect(store.activeTask(bot.id)?.threadId).toBe(task.threadId);
    await store.deleteProject(bot.id, other.id);
    expect(task.projectId).toBeUndefined();
    expect(task.busy).toBe(true);
    expect(store.messagesFor(task.threadId).at(-1)?.text).toBe("Keep this conversation");
    expect(store.taskByThread(bot.id, legacyThread)).toBeTruthy();
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.projects).toEqual([{ id: project.id, name: "Site" }]);
    expect(reloaded.taskByThread(bot.id, next.threadId)?.projectId).toBe(project.id);
    expect(reloaded.taskByThread(bot.id, task.threadId)?.projectId).toBeUndefined();
    expect(reloaded.projectBotForTask(bot.id, task.threadId)?.modelSelection).toEqual(running.modelSelection);
  });

  it("persists folder order and emoji without creating threads or changing their settings", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    const originalThread = bot.threadId;
    const originalTasks = structuredClone(store.tasks(bot.id));
    const first = store.createProject(bot.id, "Website", "👩🏽‍💻")!;
    const second = store.createProject(bot.id, "Research", "🇮🇳")!;
    const legacy = store.createProject(bot.id, "No emoji")!;
    expect(bot.threadId).toBe(originalThread);
    expect(store.tasks(bot.id)).toEqual(originalTasks);
    expect(legacy).toEqual({ id: legacy.id, name: "No emoji" });
    const changes: unknown[] = [];
    store.onChange((change) => changes.push(change));
    expect(store.reorderProjects(bot.id, [legacy.id, second.id, first.id])).toEqual([legacy, second, first]);
    expect(changes).toEqual([{ type: "bot", botId: bot.id }]);
    let reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.projects).toEqual([legacy, second, first]);
    expect(reloaded.tasks(bot.id)).toEqual(originalTasks);
    expect(reloaded.patchProject(bot.id, first.id, { name: "Site", emoji: "❤️" })).toMatchObject({ name: "Site", emoji: "❤️" });
    reloaded = new Store(selection);
    expect(reloaded.project(bot.id, first.id)?.emoji).toBe("❤️");
    expect(reloaded.patchProject(bot.id, first.id, { emoji: null })).not.toHaveProperty("emoji");
    reloaded = new Store(selection);
    expect(reloaded.project(bot.id, first.id)).toEqual({ id: first.id, name: "Site" });
    expect(reloaded.bot(bot.id)?.projects?.map((project) => project.id)).toEqual([legacy.id, second.id, first.id]);
    expect(reloaded.project(bot.id, second.id)?.emoji).toBe("🇮🇳");
    expect(reloaded.tasks(bot.id)).toEqual(originalTasks);
  });

  it("rejects invalid folder order and emoji without partially changing saved state", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    const sibling = await store.createBot();
    const first = store.createProject(bot.id, "One", "📁")!;
    const second = store.createProject(bot.id, "Two", "🔬")!;
    const foreign = store.createProject(sibling.id, "Sibling")!;
    for (const ids of [[], [first.id], [first.id, first.id], [first.id, "missing"], [first.id, foreign.id], [first.id, second.id, foreign.id]]) {
      expect(store.reorderProjects(bot.id, ids)).toBeNull();
    }
    expect(store.reorderProjects("missing-bot", [])).toBeNull();
    expect(store.createProject(bot.id, "Invalid", "two words")).toBeNull();
    expect(store.patchProject(bot.id, first.id, { name: "Should not change", emoji: "📁📁" })).toBeNull();
    expect(store.patchProject(sibling.id, first.id, { emoji: "⭐" })).toBeNull();
    expect(new Store(selection).bot(bot.id)?.projects).toEqual([first, second]);
    const task = (await store.createTask(bot.id, "Keep thread", true, first.id))!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: "Keep history" });
    await store.deleteProject(bot.id, first.id);
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.projects).toEqual([second]);
    expect(reloaded.taskByThread(bot.id, task.threadId)?.projectId).toBeUndefined();
    expect(reloaded.messagesFor(task.threadId).at(-1)?.text).toBe("Keep history");
  });

  it("accepts one Unicode emoji, including composed forms, but not text or incomplete components", () => {
    for (const emoji of ["📁", "🗂️", "👩🏽‍💻", "👩‍👩‍👦", "🇮🇳", "👍🏽", "❤️", "♥", "1️⃣"]) {
      expect(isProjectEmoji(emoji), emoji).toBe(true);
    }
    for (const emoji of ["", "folder", "📁📁", "📁x", "📁\n", " 📁", "1", "🇮", "🏽", "📁\u200d", "☕🏽", "a".repeat(65), null, 1, {}]) {
      expect(isProjectEmoji(emoji), JSON.stringify(emoji)).toBe(false);
    }
  });

  it("discards unshipped folder model defaults without changing saved thread models", async () => {
    const store = new Store(selection);
    const bot = await store.createBot();
    const sibling = await store.createBot();
    const project = store.createProject(bot.id, "General", "⭐")!;
    store.patchTask(bot.id, bot.threadId, { modelSelection: { instanceId: "codex", model: "existing-thread" } });
    expect((await store.createTask(bot.id, undefined, false, project.id))?.modelSelection).toBeUndefined();
    await expect(store.createTask(sibling.id, undefined, false, project.id)).resolves.toBeNull();
    await expect(store.patchTask(sibling.id, sibling.threadId, { projectId: project.id })).resolves.toBeNull();
    expect(store.deleteProject(sibling.id, project.id)).toBeNull();
    expect(store.patchProject(sibling.id, project.id, { name: "Wrong owner" })).toBeNull();
    const saved = savedBots();
    Object.assign(saved.find((entry) => entry.id === bot.id)!.projects![0], { modelSelection: { instanceId: "codex", model: "removed-folder-default" } });
    writeRegistry(DATA_DIR, { bots: saved });
    const reloaded = new Store(selection);
    expect(reloaded.project(bot.id, project.id)).toEqual({ id: project.id, name: "General", emoji: "⭐" });
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.modelSelection).toEqual({ instanceId: "codex", model: "existing-thread" });
    expect((await reloaded.createTask(bot.id, undefined, false, project.id))?.modelSelection).toBeUndefined();
  });

  it("pins a thread without storing false, and advances updatedAt from a message without rewriting bots.json", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const task = (await store.createTask(bot.id, "Pinned later"))!;
    const before = readFileSync(join(DATA_DIR, "bots.json"));
    const message = store.appendMessage(task.threadId, { role: "user", kind: "text", text: "still here" });
    expect(store.taskByThread(bot.id, task.threadId)?.updatedAt).toBe(message.at);
    expect(readFileSync(join(DATA_DIR, "bots.json"))).toEqual(before);
    expect((await store.patchTask(bot.id, task.threadId, { pinned: true }))?.pinned).toBe(true);
    expect(savedBots().find((entry) => entry.id === bot.id)!.tasks!.find((entry) => entry.threadId === task.threadId)!.pinned).toBe(true);
    expect((await store.patchTask(bot.id, task.threadId, { pinned: false }))?.pinned).toBeUndefined();
    expect("pinned" in savedBots().find((entry) => entry.id === bot.id)!.tasks!.find((entry) => entry.threadId === task.threadId)!).toBe(false);
    const group = await store.createGroup("Channel", [bot.id], false);
    const channel = (await store.createGroupTask(group.id, "Side"))!;
    expect((await store.patchGroupTask(group.id, channel.threadId, { pinned: true }))?.pinned).toBe(true);
    expect(savedGroups().find((entry) => entry.id === group.id)!.tasks!.find((entry) => entry.threadId === channel.threadId)!.pinned).toBe(true);
    await store.patchGroupTask(group.id, channel.threadId, { pinned: false });
    expect("pinned" in savedGroups().find((entry) => entry.id === group.id)!.tasks!.find((entry) => entry.threadId === channel.threadId)!).toBe(false);
    const restarted = new Store(selection);
    expect(restarted.taskByThread(bot.id, task.threadId)?.updatedAt).toBe(message.at);
  });

  it("orders terminal completion after newer activity and repairs its persisted stamp", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const task = (await store.createTask(bot.id, "Running"))!;
    const other = (await store.createTask(bot.id, "Other"))!;
    const at = task.createdAt;
    const reply = store.appendMessage(task.threadId, { role: "bot", kind: "text", text: "Working", turnId: "turn", at: at + 10 });
    store.appendMessage(other.threadId, { role: "user", kind: "text", text: "New", at: at + 20 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(at + 30);
    try {
      const terminal = store.markTerminalAssistantMessage(task.threadId, "turn");
      expect(terminal?.at).toBe(reply.at);
      expect(store.taskByThread(bot.id, task.threadId)?.lastThreadOrderAt).toBe(at + 30);
      expect(new Store(selection).taskByThread(bot.id, task.threadId)?.lastThreadOrderAt).toBe(at + 30);
      clock.mockReturnValue(at + 40);
      store.markTerminalAssistantMessage(task.threadId, "turn");
      expect(store.taskByThread(bot.id, task.threadId)?.lastThreadOrderAt).toBe(at + 30);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["bot", "group"])("keeps %s completion time separate from its visible update time", async (kind) => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const group = await store.createGroup("Channel", [bot.id], false);
    const task = kind === "bot" ? (await store.createTask(bot.id, "Running"))! : (await store.createGroupTask(group.id, "Running"))!;
    const readTask = (current: Store) => kind === "bot" ? current.taskByThread(bot.id, task.threadId) : current.groupTaskByThread(group.id, task.threadId);
    const at = task.createdAt;
    store.appendMessage(task.threadId, { role: "bot", kind: "text", text: "Working", turnId: "turn", at: at + 10 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(at + 30);
    try {
      store.markTerminalAssistantMessage(task.threadId, "turn");
      expect(readTask(store)).toMatchObject({ updatedAt: at + 10, lastThreadOrderAt: at + 30 });
      expect(readTask(new Store(selection))).toMatchObject({ updatedAt: at + 10, lastThreadOrderAt: at + 30 });
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["bot", "group"])("keeps imported %s completion time separate from its visible update time", async (kind) => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const group = await store.createGroup("Channel", [bot.id], false);
    const task = kind === "bot" ? (await store.createTask(bot.id, "Imported"))! : (await store.createGroupTask(group.id, "Imported"))!;
    const readTask = (current: Store) => kind === "bot" ? current.taskByThread(bot.id, task.threadId) : current.groupTaskByThread(group.id, task.threadId);
    const at = task.createdAt;
    store.importTranscript(task.threadId, [{ id: "reply", role: "bot", kind: "text", text: "Done", at: at + 10, turnId: "turn", turnTerminal: true, turnCompletedAt: at + 30, parentId: null }], "reply");
    expect(readTask(store)).toMatchObject({ updatedAt: at + 10, lastThreadOrderAt: at + 30 });
    expect(readTask(new Store(selection))).toMatchObject({ updatedAt: at + 10, lastThreadOrderAt: at + 30 });
  });

  it("tracks completed replies and person messages for thread ordering across restarts", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({}, { seedMessages: false });
    const task = (await store.createTask(bot.id, "Notes"))!;
    const at = task.createdAt;
    store.appendMessage(task.threadId, { role: "bot", kind: "text", text: "Thinking", turnId: "turn-1", at: at + 10 });
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: "Peer", peerAsk: { botId: "peer", name: "Peer" }, at: at + 20 });
    expect(store.taskByThread(bot.id, task.threadId)?.lastThreadOrderAt).toBeUndefined();
    const reply = store.appendMessage(task.threadId, { role: "bot", kind: "text", text: "Working", turnId: "turn-1", at: at + 25 });
    expect(store.taskByThread(bot.id, task.threadId)?.lastThreadOrderAt).toBeUndefined();
    const clock = vi.spyOn(Date, "now").mockReturnValue(at + 26);
    try {
      expect(store.markTerminalAssistantMessage(task.threadId, "turn-1")?.at).toBe(reply.at);
      expect(store.taskByThread(bot.id, task.threadId)?.lastThreadOrderAt).toBe(at + 26);
      expect(new Store(selection).taskByThread(bot.id, task.threadId)?.lastThreadOrderAt).toBe(at + 26);
    } finally {
      clock.mockRestore();
    }
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: "Hello", at: at + 30 });
    store.appendMessage(task.threadId, { role: "bot", kind: "activity", text: "Working", at: at + 40 });
    expect(store.taskByThread(bot.id, task.threadId)).toMatchObject({ lastThreadOrderAt: at + 30, updatedAt: at + 40 });
    expect(new Store(selection).taskByThread(bot.id, task.threadId)?.lastThreadOrderAt).toBe(at + 30);
  });
});