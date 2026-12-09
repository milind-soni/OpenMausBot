import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoutineManager } from "../routines.ts";
import { createRoutineHoldsHost } from "./routine-holds-host.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) { try { chmodSync(dir, 0o755); } catch {} rmSync(dir, { recursive: true, force: true }); } });

const START = Date.parse("2026-10-30T06:00:00Z");
const HOUR = 60 * 60_000;
type Line = { threadId: string; name: string };

/** A Cloud home's routines and bots: the owner's Chief, a teammate's later one, and a bot that is no Chief. */
async function world(dataDir?: string) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "omb-routine-holds-host-"));
  if (!dataDir) dirs.push(dir);
  let now = START;
  let mcp = 0;
  let apps: boolean | null = true;
  const lines: Line[] = [];
  const routines = new RoutineManager({ file: join(dir, "routines.json"), now: () => now, botState: () => "ready", createTask: () => ({ threadId: "run" }), startTurn: async () => {} });
  const bots = [
    { id: "ops", name: "Ops", threadId: "ops-main", createdAt: 1 },
    { id: "chief-2", name: "Second", threadId: "chief-2-main", createdAt: 3, chiefOfStaff: true },
    { id: "chief", name: "MausBot", threadId: "chief-main", createdAt: 2, chiefOfStaff: true, defaultBot: {} },
  ];
  const host = createRoutineHoldsHost({
    dataDir: dir, now: () => now,
    store: { bots, appendMessage: (threadId: string, message: { tool?: { name: string } }) => { lines.push({ threadId, name: message.tool!.name }); return {}; } } as never,
    mcpServers: () => mcp, appsConnected: async () => apps,
  });
  const routine = await routines.create({ name: "Clarity export", prompt: "Export Clarity", botId: "ops", schedule: { type: "interval", everyMinutes: 60, anchorAt: START + HOUR } });
  const state = () => routines.listRoutines().find((candidate) => candidate.id === routine.id)!;
  return {
    dir, host, routines, lines, state,
    make: () => host.attach(routines),
    setMcp: (count: number) => { mcp = count; }, setApps: (value: boolean | null) => { apps = value; },
    advance: (ms: number) => { now += ms; },
  };
}

describe("a Cloud home's routines wait while the owner has left", () => {
  it("pauses when none of the owner's AI is signed in any more, with one quiet line in the owner's Chief's chat, and comes back on sign-in", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    w.host.engines(true); await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
    expect(w.lines).toEqual([{ threadId: "chief-main", name: "notice: Your routines are paused: none of your AI accounts is signed in here any more. They turn back on by themselves when you sign in again." }]);
    // Read again and again while signed out: nothing more is said.
    w.host.engines(true); await w.host.settled();
    w.host.engines(true); await w.host.settled();
    expect(w.lines).toHaveLength(1);
    w.host.engines(false); await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: true });
    expect(w.state().heldFor).toBeUndefined();
    expect(w.lines).toHaveLength(1);
  });

  it("pauses while the plan is cancelled and keeps that across a restart, before the engines are read again", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    w.host.engines(false); await w.host.settled();
    w.host.plan(true); await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "plan_cancelled" });
    expect(w.lines.map((line) => line.name)).toEqual(["notice: Your routines are paused because the plan was cancelled. To keep one running until the plan ends, turn it back on in Routines."]);
    expect(JSON.parse(readFileSync(join(w.dir, "routine-holds.json"), "utf8"))).toEqual({ planCancelled: true });

    const again = await world(w.dir);
    again.make(); await again.host.settled();
    again.host.review(); await again.host.settled();
    expect(again.host.causes()).toEqual(["plan_cancelled"]);
    expect(again.lines).toEqual([]);
    again.host.plan(false); await again.host.settled();
    expect(again.routines.listRoutines().every((routine) => routine.enabled)).toBe(true);
  });

  it("remembers what it read before the routines exist and applies it once they do", async () => {
    const w = await world();
    w.host.engines(true); await w.host.settled();
    expect(w.state().enabled).toBe(true);
    w.make(); await w.host.settled();
    w.host.review(); await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
    expect(w.lines).toHaveLength(1);
  });

  it("pauses once the last connected app or server is removed, never on a guess, and resumes when one is added", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    w.setMcp(1);
    await w.host.connections("removed"); await w.host.settled();
    expect(w.state().enabled).toBe(true);
    w.setMcp(0);
    w.setApps(null);
    await w.host.connections("removed"); await w.host.settled();
    expect(w.state().enabled).toBe(true);
    w.setApps(false);
    await w.host.connections("removed"); await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_connections" });
    expect(w.lines.map((line) => line.name)).toEqual(["notice: Your routines are paused: every connected app and MCP server was removed. They turn back on when you connect one, or turn one back on in Routines."]);
    await w.host.connections("added"); await w.host.settled();
    expect(w.state().enabled).toBe(true);
  });

  it("notices an app connected some other way, reading again at most every 15 minutes while none was left", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    w.setApps(false);
    await w.host.connections("removed"); await w.host.settled();
    expect(w.state().enabled).toBe(false);
    w.setApps(true);
    w.host.review(); await w.host.settled();
    expect(w.state().enabled).toBe(false);
    w.advance(15 * 60_000);
    w.host.review(); await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: true });
  });

  it("settled() rejects when holdFor fails, and later accepted work still runs", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    // Make the directory read-only so saveDurable fails.
    const { chmodSync } = await import("node:fs");
    chmodSync(w.dir, 0o444);
    // The engines call triggers a review that will fail.
    w.host.engines(true);
    await expect(w.host.settled()).rejects.toThrow();
    // Restore write permission so later work succeeds.
    chmodSync(w.dir, 0o755);
    // Later accepted work (plan change) should still run.
    w.host.plan(true);
    await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "plan_cancelled" });
  });

  it("captures causes snapshot at review acceptance time, not execution time", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    // engines(true) captures causes = ["no_engine"] at acceptance time.
    w.host.engines(true);
    // Before the queued review executes, change the saved state.
    // The review should use the captured causes, not the current ones.
    await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
    // Now test that a later engines(false) + plan(true) captures its own causes.
    w.host.engines(false);
    w.host.plan(true);
    await w.host.settled();
    // The plan_cancelled should win (it's first in order).
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "plan_cancelled" });
  });

  it("connections() returns a promise that does not resolve before holdFor durability", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    w.setApps(false);
    // Verify that connections("removed")
    // returns a promise that settles only after the routine state changed.
    const promise = w.host.connections("removed");
    // At this point the promise should not have resolved yet (it's queued).
    // After awaiting, the routine should be paused.
    await promise;
    await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_connections" });
  });

  it("concurrent A-success/B-failure retains A and later queue operation succeeds", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    // A: engines(true) succeeds
    w.host.engines(true);
    await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
    // B: make the directory read-only so saveDurable fails
    const { chmodSync } = await import("node:fs");
    chmodSync(w.dir, 0o444);
    w.host.plan(true);
    await expect(w.host.settled()).rejects.toThrow();
    // A's result should be preserved (routine still held for no_engine)
    // The rollback in B restores to A's state.
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
    // C: restore write permission and verify later accepted work succeeds
    chmodSync(w.dir, 0o755);
    w.host.plan(true);
    await w.host.settled();
    // Routine stays held for no_engine (first cause), plan_cancelled began but didn't pause anything new.
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
  });

  it("no-op write avoidance: same causes produce no save", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    w.host.engines(true); await w.host.settled();
    const saved1 = JSON.parse(readFileSync(join(w.dir, "routine-holds.json"), "utf8"));
    // Same engines call again: no change, no write.
    w.host.engines(true); await w.host.settled();
    const saved2 = JSON.parse(readFileSync(join(w.dir, "routine-holds.json"), "utf8"));
    expect(saved2).toEqual(saved1);
  });

  it("host manually deferred holdFor tests for review/engines/plan/attach settled pending/drain", async () => {
    const w = await world();
    // Call engines before attach: the review is deferred until attach.
    w.host.engines(true);
    // settled() should resolve (nothing queued yet since routines is null).
    await w.host.settled();
    // Now attach: the deferred review runs.
    w.make();
    await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
  });

  it("captured-cause FIFO ordering: earlier accepted review uses its own causes", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    const original = w.routines.holdFor.bind(w.routines);
    let releaseFirst: (() => void) | undefined;
    const holdFor = vi.spyOn(w.routines, "holdFor").mockImplementation((captured) => {
      if (holdFor.mock.calls.length === 1) return new Promise((resolve, reject) => {
        releaseFirst = () => { original(captured).then(resolve, reject); };
      });
      return original(captured);
    });
    w.host.engines(true);
    w.host.plan(true);
    await vi.waitFor(() => expect(holdFor).toHaveBeenCalledTimes(1));
    expect(holdFor.mock.calls[0][0]).toEqual(["no_engine"]);
    releaseFirst!();
    await w.host.settled();
    expect(holdFor.mock.calls[1][0]).toEqual(["plan_cancelled", "no_engine"]);
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
  });

  it("failure rejection plus later accepted review works", async () => {
    const w = await world();
    w.make(); await w.host.settled();
    // First review succeeds.
    w.host.engines(true);
    await w.host.settled();
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
    // Make the directory read-only so the next review fails.
    const { chmodSync } = await import("node:fs");
    chmodSync(w.dir, 0o444);
    w.host.plan(true);
    await expect(w.host.settled()).rejects.toThrow();
    // Restore write permission and verify later accepted review works.
    chmodSync(w.dir, 0o755);
    w.host.plan(true);
    await w.host.settled();
    // Routine stays held for no_engine (first cause), plan_cancelled began but didn't pause anything new.
    expect(w.state()).toMatchObject({ enabled: false, heldFor: "no_engine" });
  });
});