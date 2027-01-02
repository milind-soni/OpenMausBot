import { rmSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { pickedHandoffOnChosenModel } from "./host/coordinate-model.ts";
import { Store } from "./store.ts";

beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });
const legacy = "company.aaaaaaaaaaaaaaaaaaaaaaaa.anthropic", stable = "company.bbbbbbbbbbbbbbbbbbbbbbbb.anthropic";

it("moves model choices, native resume cursors and handed-message records to the stable id", () => {
  const store = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const bot = store.createBot({ modelSelection: { instanceId: legacy, model: "claude-company" } }, { seedMessages: false });
  const other = store.createBot({}, { seedMessages: false });
  const second = store.createTask(bot.id, "Second")!;
  store.patchTask(bot.id, second.threadId, { modelSelection: { instanceId: legacy, model: "claude-company" } });
  store.setResumeCursor(bot.id, legacy, "native-session-1", bot.threadId);
  store.markTaskDispatched(bot.id, bot.threadId, legacy);
  store.setHandedMessages(bot.id, bot.threadId, legacy, { session: "native-session-1", through: "m1" } as never);
  expect(store.renameInstances(new Map([[legacy, stable]]))).toBe(1);
  const reloaded = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const moved = reloaded.bot(bot.id)!, task = reloaded.taskByThread(bot.id, bot.threadId)!;
  expect(moved.modelSelection).toEqual({ instanceId: stable, model: "claude-company" });
  expect(reloaded.taskByThread(bot.id, second.threadId)?.modelSelection).toEqual({ instanceId: stable, model: "claude-company" });
  expect(task.resumeCursors).toEqual({ [stable]: "native-session-1" });
  expect(task.lastInstanceId).toBe(stable);
  expect(task.handedMessages).toEqual({ [stable]: { session: "native-session-1", through: "m1" } });
  expect(reloaded.bot(other.id)?.modelSelection.instanceId).toBe("personal");
  expect(reloaded.renameInstances(new Map([[legacy, stable]]))).toBe(0);
});

it("renames a picked hand-off's chosen model, so the thread stays on its choice", () => {
  const store = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const bot = store.createBot({}, { seedMessages: false });
  const picked = { instanceId: legacy, model: "claude-company", effort: "high" as const, variant: "fast" };
  const openedBy = { botId: "chief", name: "Chief", threadId: "chief-thread", at: 123, oneShot: true as const, pickedModel: picked };
  const task = store.createTask(bot.id, "Picked", false, undefined, openedBy, undefined, picked)!;
  expect(store.renameInstances(new Map([[legacy, stable]]))).toBe(1);
  const reloaded = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const moved = reloaded.taskByThread(bot.id, task.threadId)!;
  expect(moved.modelSelection).toEqual({ ...picked, instanceId: stable });
  expect(moved.openedBy).toEqual({ ...openedBy, pickedModel: { ...picked, instanceId: stable } });
  expect(pickedHandoffOnChosenModel(moved)).toBe(true);
});

it("keeps an entry that already exists under the stable id", () => {
  const store = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const bot = store.createBot({}, { seedMessages: false });
  store.setResumeCursor(bot.id, stable, "newer", bot.threadId);
  store.setResumeCursor(bot.id, legacy, "older", bot.threadId);
  store.renameInstances(new Map([[legacy, stable]]));
  expect(store.taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({ [stable]: "newer" });
});
