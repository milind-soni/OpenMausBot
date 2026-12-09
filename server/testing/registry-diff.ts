// The differential harness for the registry (docs/design/threads-in-sqlite.md, section 9): a seeded random sequence of
// Store operations on bots, rooms and their threads, driven through the Store's public calls only, so the same sequence
// runs against any Store: today's against a recorded golden (server/registry-bytes.test.ts), and from stage (b) a JSON
// Store against a rows Store. Everything is synchronous, so no timer (a "later" save) runs between two steps; time and
// ids are the caller's to pin (pinRegistryClock).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

import { OwnedFile } from "../atomic.ts";
import type { ModelSelection } from "../contracts.ts";
import { batchSaves, flushLaterSaves } from "../save-batch.ts";
import type { Store } from "../store.ts";
import { registryFaults, type RegistryFaultPoint } from "./registry-faults.ts";

export const REGISTRY_SELECTION = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

/** mulberry32: small, seedable, the same on every platform. */
export function seededRandom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (below: number) => Math.floor(next() * below);
  return { next, int, pick: <T>(items: readonly T[]): T | undefined => (items.length ? items[int(items.length)] : undefined), chance: (p: number) => next() < p };
}
export type SeededRandom = ReturnType<typeof seededRandom>;

/** Date and every id the Store makes (newId reads crypto.randomUUID) follow a counter from here on. */
export function pinRegistryClock(start = 1_800_000_000_000): { tick(ms?: number): void; restore(): void } {
  let now = start, ids = 0;
  vi.useFakeTimers({ toFake: ["Date"], now });
  const uuid = vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${(++ids).toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`);
  return {
    tick: (ms = 1_000) => { now += ms; vi.setSystemTime(now); },
    restore: () => { uuid.mockRestore(); vi.useRealTimers(); },
  };
}

/** The Store under test and how to start it again on the same folder. */
export interface RegistrySubject {
  store: Store;
  restart(): void;
}

type Ctx = { subject: RegistrySubject; store: Store; rng: SeededRandom; step: number };
type Op = { name: string; weight: number; run(ctx: Ctx): string | void };

const botOf = ({ store, rng }: Ctx) => rng.pick(store.bots);
const roomOf = ({ store, rng }: Ctx) => rng.pick(store.groups.filter((group) => !group.dm && group.tasks?.length));
function botThread(ctx: Ctx) {
  const bot = botOf(ctx);
  const task = bot && ctx.rng.pick(bot.tasks ?? []);
  return bot && task ? { botId: bot.id, threadId: task.threadId } : undefined;
}
function roomThread(ctx: Ctx) {
  const room = roomOf(ctx);
  const task = room && ctx.rng.pick(room.tasks ?? []);
  return room && task ? { groupId: room.id, threadId: task.threadId } : undefined;
}
const say = (ctx: Ctx, threadId: string) => ctx.store.appendMessage(threadId, { kind: "text", role: ctx.rng.chance(0.5) ? "user" : "bot", text: `Line ${ctx.step}: about the ${ctx.rng.pick(["plan", "budget", "launch", "bug"])}` });
const someOf = <T>(rng: SeededRandom, items: readonly T[], most: number): T[] => items.filter(() => rng.chance(Math.min(1, most / Math.max(1, items.length))));
const bookkeeping = (ctx: Ctx, at: { botId: string; threadId: string }) => {
  const { store, step } = ctx;
  store.markTaskDispatched(at.botId, at.threadId, step % 2 ? "claude" : "codex");
  store.setResumeCursor(at.botId, "claude", `cursor-${step}`, at.threadId);
  store.setHandedMessages(at.botId, at.threadId, "claude", { session: `cursor-${step}`, ids: [String(step)] } as never);
  store.setTaskAskedAt(at.botId, at.threadId, Date.now());
};

/** Every operation the stages must agree on. A step whose target is missing does nothing. */
export const REGISTRY_OPS: readonly Op[] = [
  { name: "create", weight: 6, run: (ctx) => { const bot = botOf(ctx); if (bot) ctx.store.createTask(bot.id, `Thread ${ctx.step}`, ctx.rng.chance(0.4)); } },
  { name: "fork", weight: 3, run: (ctx) => {
    const at = botThread(ctx); if (!at) return;
    say(ctx, at.threadId);
    ctx.store.forkTask(at.botId, at.threadId, undefined);
  } },
  { name: "message", weight: 10, run: (ctx) => { const at = ctx.rng.chance(0.7) ? botThread(ctx) : roomThread(ctx); if (at) say(ctx, at.threadId); } },
  { name: "rename", weight: 5, run: (ctx) => { const at = botThread(ctx); if (at) ctx.store.renameTask(at.botId, at.threadId, `Renamed ${ctx.step}`); } },
  { name: "title-first", weight: 2, run: (ctx) => { const at = botThread(ctx); if (at) ctx.store.titleTaskFromFirstMessage(at.botId, `First words ${ctx.step}`, at.threadId); } },
  { name: "patch", weight: 5, run: (ctx) => {
    const at = botThread(ctx); if (!at) return;
    const patch = ctx.rng.pick([{ unread: ctx.rng.chance(0.5) }, { pinned: ctx.rng.chance(0.5) }, { archivedAt: ctx.rng.chance(0.5) ? Date.now() : undefined }, { snoozedUntil: 0 }, { link: `https://example.test/${ctx.step}` }])!;
    ctx.store.patchTask(at.botId, at.threadId, patch as never);
    return Object.keys(patch)[0];
  } },
  { name: "patch-later", weight: 3, run: (ctx) => { const at = botThread(ctx); if (at) ctx.store.patchTask(at.botId, at.threadId, { lastContextModel: `model-${ctx.step % 3}` } as never); } },
  { name: "turn-end-unread", weight: 2, run: (ctx) => { const at = botThread(ctx); if (at) ctx.store.patchTask(at.botId, at.threadId, { unread: true }, { turnEnd: true }); } },
  { name: "activity", weight: 5, run: (ctx) => {
    const at = botThread(ctx); if (!at) return;
    if (ctx.rng.chance(0.3)) ctx.store.patchTask(at.botId, at.threadId, { snoozedUntil: 0 } as never);
    ctx.store.setTaskActivity(at.botId, at.threadId, ctx.rng.pick(["working", "idle", "waiting-on-you"] as const)!);
  } },
  { name: "switch", weight: 3, run: (ctx) => { const at = botThread(ctx); if (at) ctx.store.switchTask(at.botId, at.threadId); } },
  { name: "opened-closed", weight: 2, run: (ctx) => {
    const at = botThread(ctx); if (!at) return;
    const other = botOf(ctx)!;
    if (ctx.rng.chance(0.5)) ctx.store.setTaskOpenedBy(at.botId, at.threadId, { botId: other.id, name: other.name, at: Date.now() });
    else ctx.store.setTaskClosedBy(at.botId, at.threadId, ctx.rng.chance(0.7) ? { botId: other.id, name: other.name, at: Date.now() } : null);
  } },
  { name: "usage", weight: 4, run: (ctx) => { const at = botThread(ctx); if (at) ctx.store.addTaskUsage(at.botId, at.threadId, { input: 10 + ctx.step, output: 5, cachedInput: 3, costUsd: 0.01 }); } },
  { name: "bookkeeping", weight: 3, run: (ctx) => { const at = botThread(ctx); if (at) bookkeeping(ctx, at); } },
  { name: "batch", weight: 4, run: (ctx) => {
    batchSaves(() => {
      for (let i = 0; i < 1 + ctx.rng.int(3); i++) { const at = botThread(ctx); if (at) bookkeeping(ctx, at); }
      const usage = botThread(ctx); if (usage && ctx.rng.chance(0.5)) ctx.store.addTaskUsage(usage.botId, usage.threadId, { input: 1, output: 1, costUsd: null });
    });
  } },
  { name: "delete", weight: 4, run: (ctx) => { const at = botThread(ctx); if (at) ctx.store.deleteTask(at.botId, at.threadId); } },
  { name: "delete-many", weight: 2, run: (ctx) => {
    const bot = botOf(ctx); if (!bot?.tasks) return;
    // Now and then every thread, so the deletion opens a fresh one.
    const ids = ctx.rng.chance(0.2) ? bot.tasks.map((task) => task.threadId) : someOf(ctx.rng, bot.tasks.map((task) => task.threadId), 3);
    ctx.store.deleteTasks(bot.id, [...ids, "no-such-thread"]);
  } },
  { name: "flush-later", weight: 6, run: () => flushLaterSaves() },
  { name: "room-create", weight: 3, run: (ctx) => { const room = roomOf(ctx); if (room) ctx.store.createGroupTask(room.id, `Room thread ${ctx.step}`, ctx.rng.chance(0.5)); } },
  { name: "room-fork", weight: 2, run: (ctx) => { const at = roomThread(ctx); if (!at) return; say(ctx, at.threadId); ctx.store.forkGroupTask(at.groupId, at.threadId, undefined); } },
  { name: "room-switch", weight: 2, run: (ctx) => { const at = roomThread(ctx); if (at) ctx.store.switchGroupTask(at.groupId, at.threadId); } },
  { name: "room-patch", weight: 3, run: (ctx) => {
    const at = roomThread(ctx); if (!at) return;
    const patch = ctx.rng.pick([{ title: `Room renamed ${ctx.step}` }, { pinned: ctx.rng.chance(0.5) }, { archivedAt: ctx.rng.chance(0.5) ? Date.now() : null }, { activity: ctx.rng.chance(0.5) ? "waiting-on-you" as const : null }])!;
    ctx.store.patchGroupTask(at.groupId, at.threadId, patch);
    return Object.keys(patch)[0];
  } },
  { name: "room-title-first", weight: 1, run: (ctx) => { const at = roomThread(ctx); if (at) ctx.store.titleGroupTaskFromFirstMessage(at.groupId, `Room first words ${ctx.step}`, at.threadId); } },
  { name: "room-read", weight: 3, run: (ctx) => { const at = roomThread(ctx); if (at) ctx.store.markGroupThreadUnread(at.groupId, at.threadId, ctx.rng.chance(0.5)); } },
  { name: "room-settings", weight: 2, run: (ctx) => { const room = roomOf(ctx); if (room) ctx.store.patchGroup(room.id, ctx.rng.chance(0.5) ? { name: `Room ${ctx.step}` } : { unread: ctx.rng.chance(0.5) }); } },
  { name: "room-delete", weight: 2, run: (ctx) => {
    const room = roomOf(ctx); if (!room?.tasks) return;
    ctx.store.deleteGroupTasks(room.id, someOf(ctx.rng, room.tasks.map((task) => task.threadId), 2));
  } },
  { name: "surface", weight: 3, run: (ctx) => { const at = botThread(ctx); if (at) ctx.store.patchTask(at.botId, at.threadId, { surface: ctx.rng.pick(["cloud", "local", "vm"]), surfaceSource: "auto" } as never); } },
  { name: "clear-surfaces", weight: 2, run: (ctx) => { const bot = botOf(ctx); if (bot) ctx.store.clearAutoSurfacePins(bot.id, ctx.rng.pick(["cloud", "local"]) as never); } },
  { name: "cwd", weight: 3, run: (ctx) => {
    const at = botThread(ctx); if (!at) return;
    const which = ctx.rng.pick(["unpin", "none", "private", "pin"] as const)!;
    if (which === "unpin") ctx.store.unpinTaskCwd(at.threadId);
    else ctx.store.pinTaskCwd(at.botId, at.threadId, `/fallback/${ctx.step}`, which === "none" ? { none: true } : which === "private" ? { privateOnly: true } : {});
    return which;
  } },
  { name: "room-cwd", weight: 2, run: (ctx) => {
    const dm = ctx.store.groups.find((group) => group.dm);
    if (dm && ctx.rng.chance(0.3)) { ctx.store.pinGroupCwd(dm.id); return "dm"; }
    const at = roomThread(ctx); if (!at) return;
    ctx.store.pinGroupCwd(at.groupId, ctx.rng.chance(0.5) ? at.threadId : undefined);
  } },
  { name: "restart", weight: 1, run: (ctx) => { flushLaterSaves(); ctx.subject.restart(); } },
];
const TOTAL_WEIGHT = REGISTRY_OPS.reduce((sum, op) => sum + op.weight, 0);
const FAILING = 0.1;
/** Where an armed failure strikes: OwnedFile.write itself (nothing touched), or a point inside the atomic write
 * (server/testing/registry-faults.ts), the last one after the file was already replaced. */
const FAULTS: readonly ("write" | RegistryFaultPoint)[] = ["write", "open", "fsync", "rename", "renamed"];

function weighted(rng: SeededRandom): Op {
  let at = rng.next() * TOTAL_WEIGHT;
  for (const op of REGISTRY_OPS) if ((at -= op.weight) < 0) return op;
  return REGISTRY_OPS.at(-1)!;
}

/** A few bots with a few threads each (the first with a folder of its own), two rooms and a direct chat, made by the
 * Store itself. */
export function seedRegistry(store: Store, rng: SeededRandom): void {
  for (let b = 0; b < 3; b++) {
    const bot = store.createBot({ name: `Bot ${b}`, title: "Researcher", description: "Harness bot", ...(b === 0 ? { cwd: "/harness/bot-0" } : {}) }, { seedMessages: false });
    for (let t = 0; t < 2 + rng.int(4); t++) store.createTask(bot.id, `Seed thread ${b}.${t}`, rng.chance(0.3));
  }
  for (let r = 0; r < 2; r++) {
    const room = store.createGroup(`Room ${r}`, store.bots.slice(0, 2 + r).map((bot) => bot.id));
    for (let t = 0; t < 1 + rng.int(3); t++) store.createGroupTask(room.id, `Seed room thread ${r}.${t}`, false);
  }
  store.createGroup("Direct", [store.bots[0]!.id], true);
  flushLaterSaves();
}

/**
 * Runs `steps` operations chosen by `rng`. About one step in ten has its next registry write fail once, at one of FAULTS
 * (the rollback path); an unused failure is withdrawn after its step. `after` sees each step: its op (with ":fail-<point>"
 * when a failure was armed), whether it threw, and the step index. The test must call installRegistryFaults() first.
 */
export function driveRegistry(subject: RegistrySubject, rng: SeededRandom, steps: number, after: (step: { index: number; op: string; threw: string | null }) => void, tick: () => void = () => {}): void {
  if (!registryFaults.installed) throw new Error("call installRegistryFaults() (server/testing/registry-faults.ts) first");
  for (let index = 0; index < steps; index++) {
    tick();
    const op = weighted(rng);
    const failing = op.name !== "restart" && op.name !== "flush-later" && rng.chance(FAILING) ? rng.pick(FAULTS)! : null;
    const write = failing === "write" ? vi.spyOn(OwnedFile.prototype, "write").mockImplementationOnce(() => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }) : null;
    registryFaults.armed = failing === "write" ? null : failing;
    let threw: string | null = null, detail: string | void = undefined;
    try {
      detail = op.run({ subject, store: subject.store, rng, step: index });
    } catch (error) {
      threw = error instanceof Error ? error.constructor.name : "thrown";
    } finally {
      write?.mockRestore();
      registryFaults.armed = null;
    }
    after({ index, op: `${op.name}${detail ? `.${detail}` : ""}${failing ? `:fail-${failing}` : ""}`, threw });
  }
}

/** Short digests of bots.json and groups.json as they are on disk now ("-" when absent), and of the Store's bots and
 * rooms in memory, live fields and key order included: what a rolled-back change left behind. */
export function registryDigest(dataDir: string, store: Store): string {
  const one = (name: string) => {
    let text: string;
    try { text = readFileSync(join(dataDir, name), "utf8"); } catch { return "-"; }
    return createHash("sha256").update(text).digest("hex").slice(0, 16);
  };
  const memory = createHash("sha256").update(JSON.stringify([store.bots, store.groups])).digest("hex").slice(0, 16);
  return `${one("bots.json")} ${one("groups.json")} ${memory}`;
}
