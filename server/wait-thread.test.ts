import { automationStatePath } from "./automation-storage.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WireMessage } from "../shared/wire.ts";
import { threadVerdict, threadWaitState, type ThreadWaitState, type ThreadWaitTarget } from "./wait-thread.ts";
import { WaitManager, type WaitRecord, type WaitNotice } from "./waits.ts";

const target: ThreadWaitTarget = { kind: "thread_settled", botId: "worker", threadId: "target", messageId: "request-1", outcome: "settled" };
const dirs: string[] = [];
const managers: WaitManager[] = [];
afterEach(() => { for (const manager of managers.splice(0)) manager.stop(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-thread-wait-")); dirs.push(dir);
  const file = join(dir, "waits.json");
  let now = 1_000_000, state: ThreadWaitState = "working";
  const read = vi.fn(() => state), post = vi.fn((_wait: WaitRecord, _notice: WaitNotice) => true), followUp = vi.fn();
  const make = () => {
    const manager = new WaitManager({ file, now: () => now, sourceAlive: () => true, botBusy: () => true, watchedThreadBusy: () => false, threadState: read, post, followUp, showCard: () => "card", settleCard: () => {} });
    managers.push(manager); return manager;
  };
  const manager = make();
  return { manager, make, file, read, post, followUp, state: (value: ThreadWaitState) => { state = value; }, advance: (ms: number) => { now += ms; }, create: (condition = target) => manager.create({ botId: "owner", threadId: "source", label: "the build", condition, followUp: "Report the result" }) };
}

it("parks until an exact thread changes, with no periodic reads or model calls", async () => {
  const f = fixture(); await f.create(); await f.manager.tick();
  const reads = f.read.mock.calls.length;
  for (let i = 0; i < 100; i++) { f.advance(5_000); await f.manager.tick(); }
  expect(f.read).toHaveBeenCalledTimes(reads);
  f.state("succeeded"); f.manager.noteThreadChanged("unrelated"); await f.manager.tick();
  expect(f.followUp).not.toHaveBeenCalled();
  f.manager.noteThreadChanged("target"); await f.manager.tick();
  f.manager.noteThreadChanged("target"); await f.manager.tick();
  expect(f.followUp).toHaveBeenCalledTimes(1);
  expect(f.post).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: "fired", text: expect.stringContaining("succeeded") }));
});

it.each(["failed", "cancelled"] as const)("settled includes %s; success-only never resumes it", async state => {
  for (const outcome of ["settled", "succeeded"] as const) {
    const f = fixture(); await f.create({ ...target, outcome }); f.state(state); f.manager.noteThreadChanged("target"); await f.manager.tick();
    expect(f.followUp).toHaveBeenCalledTimes(outcome === "settled" ? 1 : 0);
    expect(f.post.mock.calls[0]?.[1]).toMatchObject({ status: outcome === "settled" ? "fired" : "stopped" });
  }
});

it.each(["waiting", "working"] as const)("never mistakes %s for settled", async state => {
  const f = fixture(); await f.create(); f.state(state); f.manager.noteThreadChanged("target"); await f.manager.tick();
  expect(f.followUp).not.toHaveBeenCalled(); expect(f.manager.all()).toHaveLength(1);
});

it.each(["missing", "interrupted"] as const)("stops without a follow-up on %s", async state => {
  const f = fixture(); await f.create(); f.state(state); f.manager.noteThreadChanged("target"); await f.manager.tick();
  expect(f.followUp).not.toHaveBeenCalled(); expect(f.manager.all()).toHaveLength(0);
});

it("reconciles saved requests after restart and never replays a completed wait", async () => {
  const f = fixture(); await f.create(); await f.manager.tick();
  expect(JSON.parse(readFileSync(automationStatePath(f.file), "utf8")).waits[0].condition).toEqual(target);
  f.manager.stop(); f.state("succeeded"); const restarted = f.make(); restarted.start();
  await expect.poll(() => f.followUp.mock.calls.length).toBe(1); restarted.stop();
  const again = f.make(); again.start(); await again.tick(); expect(f.followUp).toHaveBeenCalledTimes(1);
});

it("cancellation and expiration prevent the action", async () => {
  const f = fixture(); const created = await f.create(); if (created.state !== "created") throw new Error("missing wait");
  f.manager.cancel(created.wait.id, "owner"); f.state("succeeded"); f.manager.noteThreadChanged("target"); await f.manager.tick(); expect(f.followUp).not.toHaveBeenCalled();
  f.state("working"); await f.create(); f.advance(24 * 60 * 60_000); await f.manager.tick();
  expect(f.followUp).not.toHaveBeenCalled(); expect(f.post.mock.calls.at(-1)?.[1]).toMatchObject({ status: "expired" });
});

it("does not confuse two requests in the same thread or unrelated bot output", () => {
  const messages = [
    { id: "request-1", role: "user", kind: "text", requestPending: false },
    { id: "reply-1", role: "bot", kind: "text", requestMessageId: "request-1", turnTerminal: true, turnSucceeded: true },
    { id: "request-2", role: "user", kind: "text", requestPending: true },
    { id: "reply-2", role: "bot", kind: "text", requestMessageId: "request-2", turnTerminal: true, turnSucceeded: false },
  ] as WireMessage[];
  expect(threadWaitState(messages, "request-1", "request-2", true)).toBe("succeeded");
  expect(threadWaitState(messages, "request-2", "request-2", true)).toBe("working");
  expect(threadWaitState(messages, "request-2", "request-2", false)).toBe("failed");
  expect(threadWaitState(messages, "unknown", undefined, false)).toBe("missing");
});

it("expires instead of resuming when a completion arrives after the deadline", async () => {
  const f = fixture(); await f.create(); f.advance(25 * 60 * 60_000); f.state("succeeded"); f.manager.noteThreadChanged("target"); await f.manager.tick();
  expect(f.followUp).not.toHaveBeenCalled(); expect(f.post.mock.calls[0]?.[1].status).toBe("expired");
});

it("does not post or retain an unsaved completion after a disk failure", async () => {
  const f = fixture(); await f.create(); const file = automationStatePath(f.file);
  unlinkSync(file); mkdirSync(file); f.state("succeeded"); f.manager.noteThreadChanged("target");
  await expect(f.manager.tick()).rejects.toThrow();
  expect(f.post).not.toHaveBeenCalled(); expect(f.followUp).not.toHaveBeenCalled(); expect(f.manager.all()[0]?.ending).toBeUndefined();
  rmSync(file, { recursive: true }); f.state("working"); await f.manager.tick();
  expect(f.followUp).not.toHaveBeenCalled();
});

it("uses independent outcomes for any and all, including a failure before another success", () => {
  const both: ThreadWaitTarget = { ...target, outcome: "succeeded", others: [{ botId: "worker", threadId: "other", messageId: "two" }] };
  const any: ThreadWaitTarget = { ...both, match: "any" };
  expect(threadVerdict(any, pin => pin.messageId === "two" ? "working" : "failed")).toEqual({ met: false });
  expect(threadVerdict(any, pin => pin.messageId === "two" ? "succeeded" : "failed").met).toBe(true);
  expect(threadVerdict(both, pin => pin.messageId === "two" ? "succeeded" : "failed").stopped).toBeTruthy();
  expect(threadVerdict(any, pin => pin.messageId === "two" ? "succeeded" : "missing").met).toBe(false);
});

it("wakes on a secondary request during a pass without waking unrelated waits", async () => {
  const f = fixture();
  await f.create({ ...target, others: [{ botId: "worker", threadId: "other", messageId: "two" }] });
  const initial = f.read.mock.calls.length;
  const pass = f.manager.tick();
  f.manager.noteThreadChanged("unrelated"); await pass;
  expect(f.read).toHaveBeenCalledTimes(initial);
  const next = f.manager.tick();
  f.state("succeeded"); f.manager.noteThreadChanged("other"); await next;
  expect(f.followUp).toHaveBeenCalledTimes(1);
});

it("hands a fired thread_idle wait to its automation like any other kind, and keeps it in the event file", async () => {
  const f = fixture();
  const created = await f.manager.create({ botId: "owner", threadId: "source", label: "the notes", condition: { kind: "thread_idle", threadId: "target", title: "Release notes" }, automationId: "automation-1" });
  expect(created).toMatchObject({ state: "created", wait: { automationId: "automation-1", condition: { kind: "thread_idle" } } });
  expect(JSON.parse(readFileSync(f.file, "utf8")).waits).toEqual([]);
  expect(JSON.parse(readFileSync(automationStatePath(f.file), "utf8")).waits).toHaveLength(1);
  await f.manager.tick();
  expect(f.followUp).toHaveBeenCalledTimes(1);
  expect(f.followUp.mock.calls[0]![0]).toMatchObject({ automationId: "automation-1", condition: { kind: "thread_idle", threadId: "target" }, ending: { status: "fired" } });
  expect(f.read).not.toHaveBeenCalled();
});

it("keeps a plain thread_idle wait in the waits file an older release reads", async () => {
  const f = fixture();
  const busy = new WaitManager({ file: f.file, now: () => 1_000_000, sourceAlive: () => true, botBusy: () => true, watchedThreadBusy: () => true, post: f.post, followUp: f.followUp, showCard: () => "card", settleCard: () => {} });
  managers.push(busy);
  expect(await busy.create({ botId: "owner", threadId: "source", label: "the notes", condition: { kind: "thread_idle", threadId: "target", title: "Release notes" } })).toMatchObject({ state: "created" });
  expect(JSON.parse(readFileSync(f.file, "utf8")).waits).toHaveLength(1);
  expect(existsSync(automationStatePath(f.file))).toBe(false);
});
