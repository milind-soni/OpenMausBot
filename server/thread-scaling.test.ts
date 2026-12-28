// A bot that webhooks drive holds thousands of threads. These check the paths that asked about each of its threads with
// a scan of all of them answer exactly as before, and in time that no longer grows with the square of the threads.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import "./server-line-packs.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { commitRegistryChange } from "./registry-save.ts";
import { Store, type BotRecord } from "./store.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";
import { createThreadBotIndex, scanBotByThread } from "./thread-bot-index.ts";

interface Owner { id: string; threadId: string; tasks?: Array<{ threadId: string }> }

/** The index as it was before thread-lookup.ts answered `owns`, kept verbatim to be compared with. */
function createThreadBotIndexBefore<Bot extends Owner>() {
  const owns = (bot: Owner, threadId: string): boolean => bot.threadId === threadId || Boolean(bot.tasks?.some((task) => task.threadId === threadId));
  const remembered = new Map<string, { bot: Bot; at: number }>();
  let list: readonly Bot[] | null = null, length = 0;
  return {
    find(bots: readonly Bot[], threadId: string): Bot | null {
      if (bots !== list || bots.length !== length) {
        remembered.clear();
        list = bots;
        length = bots.length;
      }
      const held = remembered.get(threadId);
      if (held && bots[held.at] === held.bot && owns(held.bot, threadId)) return held.bot;
      const at = bots.findIndex((bot) => owns(bot, threadId));
      if (at < 0) {
        remembered.delete(threadId);
        return null;
      }
      if (remembered.size >= 50_000) remembered.clear();
      remembered.set(threadId, { bot: bots[at]!, at });
      return bots[at]!;
    },
  };
}

/** A fixed sequence, so a failure repeats. */
function sequence(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state % below;
  };
}

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("the thread-to-bot index, against the one it replaces", () => {
  for (const seed of [1, 2, 3, 4]) {
    it(`gives the same bot as before for every question, through 3,000 edits made in place (seed ${seed})`, () => {
      const next = sequence(seed);
      const before = createThreadBotIndexBefore<Owner>(), after = createThreadBotIndex<Owner>();
      let bots: Owner[] = [];
      let made = 0;
      const ids: string[] = ["never-a-thread"];
      const thread = () => { const id = `t${made++}`; ids.push(id); return id; };
      // Old ids come back: the same id on two bots, or twice on one, is what the remembered answer is weakest on.
      const reused = () => (next(4) === 0 ? ids[next(ids.length)]! : thread());
      const bot = (): Owner => { const main = thread(); return { id: `b${made++}`, threadId: main, tasks: [{ threadId: main }, ...Array.from({ length: next(6) }, () => ({ threadId: reused() }))] }; };
      const any = () => bots[next(bots.length)]!;
      const someTasks = () => { const owner = bots.length ? any() : undefined; return owner?.tasks ? { owner, tasks: owner.tasks } : undefined; };
      const changes: Array<() => void> = [
        () => { bots.push(bot()); },
        () => { bots.unshift(bot()); },
        () => { if (bots.length > 1) bots.splice(next(bots.length), 1); },
        () => { bots = bots.map((each) => ({ ...each })); },
        () => { bots = [...bots]; },
        () => { const it = someTasks(); it?.tasks.push({ threadId: reused() }); },
        () => { const it = someTasks(); it?.tasks.unshift({ threadId: reused() }); },
        () => { const it = someTasks(); if (it?.tasks.length) it.tasks.splice(next(it.tasks.length), 1 + next(2)); },
        () => { const it = someTasks(); if (it?.tasks.length) it.tasks.splice(next(it.tasks.length), 0, { threadId: reused() }, { threadId: reused() }); },
        () => { const it = someTasks(); if (it?.tasks.length) it.tasks[next(it.tasks.length)] = { threadId: reused() }; },
        () => { const it = someTasks(); if (it?.tasks.length) it.tasks[next(it.tasks.length)]!.threadId = reused(); },
        () => { const it = someTasks(); it?.tasks.reverse(); },
        () => { const it = someTasks(); if (it) it.tasks.length = next(it.tasks.length + 1); },
        () => { const it = someTasks(); if (it) it.owner.tasks = [...it.tasks]; },
        () => { const it = someTasks(); if (it) it.owner.tasks = it.tasks.filter((_, at) => at % 2 === 0); },
        () => { const it = someTasks(); if (it?.tasks.length) it.owner.threadId = it.tasks[next(it.tasks.length)]!.threadId; },
        () => { if (bots.length) { const owner = any(); owner.threadId = reused(); delete owner.tasks; } },
        () => { if (bots.length) any().tasks = [{ threadId: reused() }]; },
        () => { if (bots.length > 1) { const a = next(bots.length), b = next(bots.length); [bots[a], bots[b]] = [bots[b]!, bots[a]!]; } },
        () => {
          // A thread moving to another bot in place: rollback and moves splice lists rather than replace them.
          if (bots.length < 2) return;
          const from = someTasks(), to = someTasks();
          const moved = from?.tasks.pop();
          if (moved && to) to.tasks.splice(next(to.tasks.length + 1), 0, moved);
        },
      ];
      const used = new Set<number>();
      let owned = 0;
      for (let step = 0; step < 3_000; step++) {
        const which = next(changes.length);
        used.add(which);
        changes[which]!();
        for (let asked = 0; asked < 10; asked++) {
          const live = bots.flatMap((each) => [each.threadId, ...(each.tasks ?? []).map((task) => task.threadId)]);
          const id = asked % 2 && live.length ? live[next(live.length)]! : ids[next(ids.length)]!;
          const was = before.find(bots, id);
          expect(after.find(bots, id), `step ${step}, change ${which}, thread ${id}`).toBe(was);
          if (was) owned += 1;
        }
      }
      expect(used.size).toBe(changes.length);
      expect(owned).toBeGreaterThan(10_000);
    });
  }
});

describe("Store.botByThread, against the index it replaces", () => {
  beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5 }); });

  it("answers as before through creates, forks, switches, deletes, renames, failed saves rolled back, and reloads", () => {
    const next = sequence(11);
    let store = new Store(selection);
    let before = createThreadBotIndexBefore<BotRecord>();
    const seen = new Set<string>(["no-such-thread"]);
    const bots = [store.createBot({ name: "Ada" }).id, store.createBot({ name: "Bo" }).id, store.createBot({ name: "Cy" }).id];
    const botId = () => bots[next(bots.length)]!;
    const threadOf = (id: string) => { const tasks = store.tasks(id); return tasks.length ? tasks[next(tasks.length)]!.threadId : undefined; };
    const failingSave = () => vi.spyOn(store as unknown as { saveBots(bots?: BotRecord[]): void }, "saveBots").mockImplementationOnce(() => { throw new Error("fixture disk full"); });
    let rolledBack = 0;
    const failed = (run: () => unknown) => { const spy = failingSave(); try { run(); } catch { rolledBack += 1; } finally { spy.mockRestore(); } };
    const ops: Array<() => void> = [
      () => { store.createTask(botId(), `thread ${next(1000)}`, next(2) === 0); },
      () => { const id = botId(), t = threadOf(id); if (t) store.switchTask(id, t); },
      () => { const id = botId(), t = threadOf(id); if (t && store.tasks(id).length > 1) store.deleteTask(id, t); },
      () => { const id = botId(), t = threadOf(id); if (t) store.deleteTasks(id, [t, threadOf(id) ?? t]); },
      () => { const id = botId(), t = threadOf(id); if (t) store.patchTask(id, t, { title: `renamed ${next(1000)}` }); },
      () => { const id = botId(), t = threadOf(id); if (t) { const said = store.appendMessage(t, { role: "user", kind: "text", text: "hi" }); store.forkTask(id, t, said.id); } },
      () => { failed(() => store.createTask(botId(), "never saved")); },
      () => { const id = botId(), t = threadOf(id); if (t && store.tasks(id).length > 1) failed(() => store.deleteTasks(id, [t])); },
      () => { const id = botId(), t = threadOf(id); if (t) failed(() => store.switchTask(id, t)); },
      () => { const id = botId(), t = threadOf(id); if (t) failed(() => store.patchTask(id, t, { approvalMode: "ask" })); },
      () => { store.reorderBots([...bots].sort(() => next(3) - 1)); },
      () => { store = new Store(selection); before = createThreadBotIndexBefore<BotRecord>(); },
    ];
    for (let step = 0; step < 400; step++) {
      const which = next(ops.length);
      ops[which]!();
      for (const bot of store.bots) for (const id of [bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)]) seen.add(id);
      for (const id of seen) {
        const was = before.find(store.bots, id);
        expect(store.botByThread(id), `step ${step}, op ${which}, thread ${id}`).toBe(was);
        expect(was).toBe(scanBotByThread(store.bots, id));
      }
    }
    expect(rolledBack).toBeGreaterThan(20);
  });

  it("finds the bot of each of 10,000 threads in a few milliseconds (each turn start asks about all of them)", () => {
    const made = new Store(selection).createBot({ name: "Webhook runner" });
    const helper = new Store(selection).createBot({ name: "Helper" });
    const registry = readRegistry(DATA_DIR);
    const bots = registry.bots;
    const stored = bots.find((bot: { id: string }) => bot.id === made.id);
    const now = Date.now();
    for (let i = 0; i < 10_000; i++) stored.tasks.push({ threadId: `run-${i}`, title: `Run ${i}`, createdAt: now - i, updatedAt: now - i, resumeCursors: {}, routineRunId: `r${i}` });
    // The helper comes first, so every question about the runner's threads also asks the helper.
    writeRegistry(DATA_DIR, { bots: [bots.find((bot: { id: string }) => bot.id === helper.id), stored] });
    const store = new Store(selection);
    const list = store.tasks(made.id), ids = list.map((task) => task.threadId);
    expect(ids.length).toBeGreaterThan(10_000);
    for (const id of ids) store.botByThread(id); // the first question about each thread is remembered
    const timed = (find: (id: string) => unknown) => { const started = performance.now(); for (const id of ids) find(id); return performance.now() - started; };
    // About 1 ms, where a scan of the list on every answer takes about 100. Both are measured here: a slow machine slows both.
    expect(Math.min(...Array.from({ length: 5 }, () => timed((id) => store.botByThread(id))))).toBeLessThan(timed((id) => list.find((task) => task.threadId === id)) / 5);
    for (const id of [...ids.slice(0, 50), ...ids.slice(-50), "not-a-thread", helper.threadId]) expect(store.botByThread(id)).toBe(scanBotByThread(store.bots, id));
  });
});

describe("a new thread whose save fails", () => {
  beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5 }); });

  type Internals = { saveBots(bots?: BotRecord[]): void; mirrorActiveTask(bot: BotRecord, task: unknown): void };
  /** createTask's change as it was committed before: with no threads named, so every thread is copied to roll back. */
  function createTaskBefore(store: Store, botId: string, activate: boolean) {
    const bot = store.bot(botId)!, task = { ...structuredClone(store.tasks(botId)[0]!), threadId: `before-${Math.random()}` };
    commitRegistryChange(bot, "bots.json", "the new thread", () => (store as unknown as Internals).saveBots(), () => {
      bot.tasks = [task, ...(bot.tasks ?? [])];
      if (activate) (store as unknown as Internals).mirrorActiveTask(bot, task);
    });
  }

  it("leaves the bot, its threads and the file as the copy-every-thread rollback did", () => {
    const next = sequence(5);
    const store = new Store(selection);
    const ids = [store.createBot({ name: "Ada" }).id, store.createBot({ name: "Bo" }).id];
    for (let i = 0; i < 30; i++) {
      const id = ids[next(2)]!;
      const made = store.createTask(id, `thread ${i}`, next(2) === 0)!;
      if (i % 3 === 0) store.patchTask(id, made.threadId, { approvalMode: "ask", pinnedMessageId: `pin-${i}` });
      if (i % 4 === 0) store.setResumeCursor(id, "claude", `session-${i}`);
    }
    const file = () => readFileSync(join(DATA_DIR, "bots.json"), "utf8");
    const state = () => JSON.stringify(store.bots);
    const changes = vi.fn();
    store.onChange(changes);
    for (let i = 0; i < 40; i++) {
      const id = ids[next(2)]!, activate = next(2) === 0;
      const bot = store.bot(id)!, list = bot.tasks, objects = [...list!], was = state(), onDisk = file();
      for (const create of [() => createTaskBefore(store, id, activate), () => store.createTask(id, "never saved", activate)]) {
        const save = vi.spyOn(store as unknown as Internals, "saveBots").mockImplementationOnce(() => { throw new Error("fixture disk full"); });
        expect(create).toThrow(/new thread/);
        save.mockRestore();
        expect(state()).toBe(was);
        expect(file()).toBe(onDisk);
        expect(bot.tasks).toBe(list);
        expect(bot.tasks!.every((task, at) => task === objects[at])).toBe(true);
      }
      expect(changes).not.toHaveBeenCalled();
    }
    // A create that saves still saves the new thread, first, and the bot's switch to it.
    const saved = store.createTask(ids[0]!, "saved", true)!;
    const reloaded = new Store(selection);
    for (const id of ids) expect(reloaded.tasks(id).map((task) => task.threadId)).toEqual(store.tasks(id).map((task) => task.threadId));
    expect(reloaded.tasks(ids[0]!)[0]).toMatchObject({ threadId: saved.threadId, title: "saved" });
    expect(reloaded.bot(ids[0]!)!.threadId).toBe(saved.threadId);
  });
});
