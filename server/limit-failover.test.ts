import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { recoveryPolicy, PendingProviderChanges, createFailoverRestoreScheduler, failoverLine, LimitFailovers, limitBackupAllowed, type LimitFailover } from "./limit-failover.ts";

const claude = { instanceId: "claude", driverKind: "claudeAgent" };
const NOW = Date.parse("2026-10-19T10:00:00Z");
const HOUR = 3_600_000;

it("rechecks restoration once per released provider, even with other updates pending", () => {
  let wakes = 0;
  const changes = new PendingProviderChanges(() => wakes++);
  changes.add("a").add("b");
  changes.delete("a");
  changes.delete("a");
  expect(wakes).toBe(1);
  changes.delete("b");
  expect(wakes).toBe(2);
});

it("keeps earlier subscription exclusions after a different backup refuses sign-in", () => {
  const first = recoveryPolicy(undefined, claude, "engine", {});
  const codex = { instanceId: "other", driverKind: "codex" };
  expect(first.allows(codex)).toBe(true);
  const retry = recoveryPolicy(first.limits, codex, "signed-out", {});
  expect(retry.allows({ ...claude, instanceId: "work" })).toBe(false);
  expect(retry.allows(codex)).toBe(false);
  expect(retry.allows(claude)).toBe(false);
  expect(retry.allows({ ...codex, instanceId: "third" })).toBe(true);
  const later = recoveryPolicy(retry.limits, { ...codex, instanceId: "third" }, undefined, {});
  expect(later.allows(codex)).toBe(false);
  expect(later.allows({ ...codex, instanceId: "fourth" })).toBe(true);
  expect(later.allows(claude)).toBe(false);
  expect(recoveryPolicy(undefined, claude, "model", {}).allows(claude)).toBe(true);
});

describe("limitBackupAllowed", () => {
  it("never rotates to another sign-in of the same subscription engine", () => {
    expect(limitBackupAllowed(claude, claude)).toBe(false);
    expect(limitBackupAllowed(claude, { instanceId: "claude-work", driverKind: "claudeAgent" }, {})).toBe(false);
    expect(limitBackupAllowed({ instanceId: "codex", driverKind: "codex" }, { instanceId: "codex-2", driverKind: "codex" })).toBe(false);
  });

  it("never moves an Antigravity account's turn to another Google account at its limit, whatever that account's environment holds", () => {
    const google = { instanceId: "antigravity", driverKind: "antigravityAgent" };
    const other = { instanceId: "antigravity-work", driverKind: "antigravityAgent" };
    expect(limitBackupAllowed(google, other, {})).toBe(false);
    expect(limitBackupAllowed(google, other, { environment: { ANTHROPIC_API_KEY: "sk-test", OPENAI_API_KEY: "sk-test" } })).toBe(false);
    expect(limitBackupAllowed(google, other, { access: "api" })).toBe(false);
    expect(limitBackupAllowed(google, claude)).toBe(true);
  });

  it("allows another engine, or the same engine on a pay-per-use key", () => {
    expect(limitBackupAllowed(claude, { instanceId: "codex", driverKind: "codex" })).toBe(true);
    expect(limitBackupAllowed(claude, { instanceId: "claude-api", driverKind: "claudeAgent" }, { environment: { ANTHROPIC_API_KEY: "sk-test" } })).toBe(true);
    expect(limitBackupAllowed(claude, { instanceId: "claude-api", driverKind: "claudeAgent" }, { access: "api" })).toBe(true);
    expect(limitBackupAllowed(claude, { instanceId: "claude-api", driverKind: "claudeAgent" }, { environment: { ANTHROPIC_API_KEY: " " } })).toBe(false);
  });

  it("lets a subscription sign-in take over when the engine at its limit is a pay-per-use key", () => {
    const subscription = { instanceId: "claude-plan", driverKind: "claudeAgent" };
    expect(limitBackupAllowed(claude, subscription, {}, { environment: { ANTHROPIC_API_KEY: "sk-test" } })).toBe(true);
    expect(limitBackupAllowed(claude, subscription, {}, { access: "api" })).toBe(true);
    expect(limitBackupAllowed(claude, subscription, {}, { environment: { ANTHROPIC_API_KEY: " " } })).toBe(false);
    expect(limitBackupAllowed(claude, subscription, {}, {})).toBe(false);
  });
});

it("says in one plain line who took over and when the limit resets", () => {
  expect(failoverLine("Claude", "Codex", undefined)).toBe("Claude hit its limit, so Codex took over.");
  expect(failoverLine("Claude", "Codex", NOW + HOUR)).toMatch(/^Claude hit its limit \(resets .+\), so Codex took over\.$/);
});

describe("LimitFailovers", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const from = { instanceId: "claude", model: "claude-sonnet-5" };
  const to = { instanceId: "codex", model: "gpt-fake-default" };
  function fixture(options: { blocked?: number | null; current?: typeof from | null; allowed?: boolean; signedOut?: () => boolean;
    roomSince?: (engine: string, model: string | undefined, since: number) => boolean; recheck?: () => void;
    modelHeld?: (engine: string, model: string) => boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "omb-limit-failovers-"));
    dirs.push(dir);
    let now = NOW;
    const state = { blocked: options.blocked ?? null, current: options.current === undefined ? to : options.current };
    const notes: string[] = [];
    const switched: LimitFailover[] = [];
    const deps = {
      file: join(dir, "limit-failovers.json"), now: () => now,
      blockedUntil: () => state.blocked, threadModel: () => state.current, signedOut: options.signedOut, roomSince: options.roomSince, recheck: options.recheck,
      modelHeld: options.modelHeld,
      switchBack: (failover: LimitFailover) => { if (options.allowed === false) return false; switched.push(failover); state.current = failover.from; return true; },
      note: (_threadId: string, line: string) => notes.push(line), engineName: (engine: string) => engine === "claude" ? "Claude" : engine,
    };
    const failovers = new LimitFailovers(deps);
    return { failovers, deps, notes, switched, state, at: (next: number) => { now = next; } };
  }

  it("keeps a switch to the bot default even when it later matches the retry target", () => {
    const f = fixture();
    for (const threadId of ["t", "other", "busy"]) {
      f.failovers.record({ botId: "scout", threadId, from, to, resetsAt: NOW + HOUR, at: NOW });
    }
    const next = { instanceId: "third", model: "other" };
    f.failovers.retarget("scout", "t", to, next);
    f.failovers.forget(["t", "other"]);
    f.state.current = next;
    f.at(NOW + HOUR + 1);
    const restarted = new LimitFailovers(f.deps);
    expect(restarted.restore("scout", "t")).toBe(false);
    expect(restarted.list().map(row => row.threadId)).toEqual(["busy"]);
    expect(f.switched).toEqual([]);
  });

  it.each([true, false])("checks the saved thread pin after restart when the retry was pinned: %s", pinned => {
    const f = fixture();
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    const next = { instanceId: "third", model: "other" };
    f.failovers.retarget("scout", "t", to, next, pinned);
    f.at(NOW + HOUR + 1);
    // The thread now follows the bot, but the restore file still contains the retry.
    const restarted = new LimitFailovers({ ...f.deps, threadModel: (_bot, _thread, pinOnly) => pinOnly ? null : next });
    expect(restarted.restore("scout", "t")).toBe(!pinned);
    expect(restarted.list()).toEqual([]);
  });

  it("restores the original engine after a generic startup retry and restart", () => {
    const f = fixture();
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    const next = { instanceId: "third", model: "other" };
    f.state.current = next;
    f.failovers.retarget("scout", "t", to, next);
    f.at(NOW + HOUR + 1);
    expect(new LimitFailovers(f.deps).restore("scout", "t")).toBe(true);
    expect(f.switched).toEqual([expect.objectContaining({ from, to: next })]);
  });

  it("goes back to the original engine at the first turn after its reset, noting it once", () => {
    const f = fixture();
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    expect(f.failovers.restore("scout", "t")).toBe(false);
    f.at(NOW + HOUR + 1);
    expect(f.failovers.restore("scout", "t")).toBe(true);
    expect(f.switched).toEqual([expect.objectContaining({ from, to })]);
    expect(f.notes).toEqual(["Claude's limit has reset, so this conversation is back on Claude."]);
    expect(f.failovers.restore("scout", "t")).toBe(false);
    expect(f.notes).toHaveLength(1);
  });

  it("stays on the backup while the engine is still known to refuse, or the switch is not allowed now", () => {
    const blocked = fixture({ blocked: NOW + 5 * HOUR });
    blocked.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    blocked.at(NOW + 2 * HOUR);
    expect(blocked.failovers.restore("scout", "t")).toBe(false);
    const refused = fixture({ allowed: false });
    refused.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    refused.at(NOW + 2 * HOUR);
    expect(refused.failovers.restore("scout", "t")).toBe(false);
    expect(refused.failovers.list()).toHaveLength(1);
  });

  it("stays on the backup while its own model is still held, though the reset it was recorded with has passed", () => {
    let held = true;
    const f = fixture({ modelHeld: () => held });
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    f.at(NOW + HOUR + 1);
    expect(f.failovers.restore("scout", "t"), "a later refusal extended the model's hold past that reset").toBe(false);
    expect(f.failovers.list(), "the move is still remembered").toHaveLength(1);
    held = false;
    expect(f.failovers.restore("scout", "t")).toBe(true);
    expect(f.switched).toEqual([expect.objectContaining({ from, to })]);
  });

  it("keeps what the conversation's own engine must clear when a second AI refuses it too", () => {
    let held = true;
    const third = { instanceId: "opencode", model: "go-default" };
    const f = fixture({ modelHeld: (engine, model) => held && engine === from.instanceId && model === from.model });
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    f.at(NOW + 30 * 60_000);
    f.failovers.record({ botId: "scout", threadId: "t", from: to, to: third, resetsAt: null, at: NOW + 30 * 60_000, why: "signed-out" });
    f.state.current = third;
    f.at(NOW + HOUR + 1);
    expect(f.failovers.restore("scout", "t"), "the model it started on is still held").toBe(false);
    held = false;
    expect(f.failovers.restore("scout", "t")).toBe(true);
    expect(f.switched).toEqual([expect.objectContaining({ from, to: third })]);
  });

  it("with no known reset, waits an hour before trying the engine again", () => {
    const f = fixture();
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: null, at: NOW });
    f.at(NOW + 30 * 60_000);
    expect(f.failovers.restore("scout", "t")).toBe(false);
    f.at(NOW + HOUR + 1);
    expect(f.failovers.restore("scout", "t")).toBe(true);
  });

  it("with a reset that had already passed when the limit refused, waits as for no known reset", () => {
    const f = fixture();
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW - 60_000, at: NOW });
    expect(f.failovers.list()).toEqual([expect.objectContaining({ resetsAt: null })]);
    f.at(NOW + 10 * 60_000);
    expect(f.failovers.restore("scout", "t"), "not back at once on a time that told nothing").toBe(false);
    f.at(NOW + HOUR + 1);
    expect(f.failovers.restore("scout", "t")).toBe(true);
  });

  it("goes back to an AI that was signed out once it is signed in again, saying so", () => {
    let out = true;
    const f = fixture({ signedOut: () => out });
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: null, at: NOW, why: "signed-out" });
    f.at(NOW + 3 * HOUR);
    expect(f.failovers.restore("scout", "t")).toBe(false);
    out = false;
    expect(f.failovers.restore("scout", "t")).toBe(true);
    expect(f.notes).toEqual(["Claude is signed in again, so this conversation is back on Claude."]);
    expect(new LimitFailovers(f.deps).list()).toEqual([]);
  });

  it("forgets a thread someone moved to another model, and remembers across a restart", () => {
    const moved = fixture({ current: { instanceId: "opencode", model: "x" } });
    moved.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW, at: NOW });
    moved.at(NOW + HOUR);
    expect(moved.failovers.restore("scout", "t")).toBe(false);
    expect(moved.failovers.list()).toEqual([]);
    const kept = fixture();
    kept.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    expect(new LimitFailovers(kept.deps).list()).toEqual([expect.objectContaining({ threadId: "t", from, to })]);
  });

  it("a second failover still goes back to the engine the conversation started on", () => {
    const f = fixture({ current: { instanceId: "grok", model: "grok-5" } });
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
    f.failovers.record({ botId: "scout", threadId: "t", from: to, to: { instanceId: "grok", model: "grok-5" }, resetsAt: NOW + 2 * HOUR, at: NOW });
    expect(f.failovers.list()).toEqual([expect.objectContaining({ from, to: { instanceId: "grok", model: "grok-5" } })]);
  });

  it("goes back at the next turn when fresh usage released the reset it was waiting on", () => {
    const limited = { instanceId: "codex", model: "gpt-fake-default" };
    const f = fixture();
    f.failovers.record({ botId: "scout", threadId: "t", from: limited, to, resetsAt: NOW + 23 * HOUR, at: NOW });
    expect(f.failovers.restore("scout", "t")).toBe(false);
    f.at(NOW + HOUR);
    expect(f.failovers.recoverHold("codex", NOW + 23 * HOUR + 30_000)).toBe(1);
    expect(f.failovers.restore("scout", "t")).toBe(true);
    expect(f.notes).toEqual(["codex's limit has reset, so this conversation is back on codex."]);
    expect(new LimitFailovers(f.deps).list()).toEqual([]);
  });

  it("leaves another engine's, another reset's, a signed-out and a meter-only failover alone", () => {
    const limited = { instanceId: "codex", model: "gpt-fake-default" };
    const f = fixture();
    f.failovers.record({ botId: "a", threadId: "a", from: limited, to, resetsAt: NOW + 23 * HOUR, at: NOW });
    f.failovers.record({ botId: "b", threadId: "b", from: limited, to, resetsAt: NOW + 2 * HOUR, at: NOW });
    f.failovers.record({ botId: "c", threadId: "c", from: limited, to, resetsAt: null, at: NOW, why: "signed-out" });
    f.failovers.record({ botId: "d", threadId: "d", from: limited, to, resetsAt: NOW + 23 * HOUR, at: NOW, meter: true });
    expect(f.failovers.recoverHold("grok", NOW + 23 * HOUR)).toBe(0);
    expect(f.failovers.recoverHold("codex", NOW + 9 * HOUR)).toBe(0);
    f.at(NOW + HOUR);
    expect(f.failovers.recoverHold("codex", NOW + 23 * HOUR)).toBe(1);
    expect(f.failovers.list().find((row) => row.threadId === "b")?.resetsAt).toBe(NOW + 2 * HOUR);
    expect(f.failovers.list().find((row) => row.threadId === "c")?.resetsAt).toBeNull();
    expect(f.failovers.list().find((row) => row.threadId === "d")?.resetsAt).toBe(NOW + 23 * HOUR);
  });
  it("goes back long before the reset it was told once usage read since the move shows room, and asks for a fresh read while it waits", () => {
    let room = false;
    const asked: Array<[string, string | undefined, number]> = [];
    let rechecks = 0;
    const f = fixture({ roomSince: (engine, model, since) => { asked.push([engine, model, since]); return room; }, recheck: () => { rechecks++; } });
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + 3 * HOUR, at: NOW });
    f.at(NOW + 10 * 60_000);
    expect(f.failovers.restore("scout", "t"), "usage still shows the limit").toBe(false);
    expect(rechecks, "a waiting conversation asks for usage to be read again").toBe(1);
    expect(asked).toEqual([["claude", "claude-sonnet-5", NOW]]);
    room = true;
    expect(f.failovers.restore("scout", "t")).toBe(true);
    expect(f.switched).toEqual([expect.objectContaining({ from, to })]);
    expect(f.notes).toEqual(["Claude's limit has reset, so this conversation is back on Claude."]);
  });

  it("never goes back on usage alone while the engine is still held, or for a sign-out", () => {
    const held = fixture({ blocked: NOW + 3 * HOUR, roomSince: () => true });
    held.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: NOW + 3 * HOUR, at: NOW });
    held.at(NOW + 10 * 60_000);
    expect(held.failovers.restore("scout", "t")).toBe(false);
    const out = fixture({ signedOut: () => true, roomSince: () => true });
    out.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: null, at: NOW, why: "signed-out" });
    out.at(NOW + 10 * 60_000);
    expect(out.failovers.restore("scout", "t")).toBe(false);
  });

  it("shortens a failover with no known reset when the hour its engine was held for ends early", () => {
    const f = fixture();
    f.failovers.record({ botId: "scout", threadId: "t", from, to, resetsAt: null, at: NOW });
    f.at(NOW + 10 * 60_000);
    expect(f.failovers.recoverHold("claude", NOW + HOUR + 2_000)).toBe(1);
    expect(f.failovers.restore("scout", "t")).toBe(true);
  });

  it("says a conversation waits on a reset only until that reset, never for a sign-out or the meter alone", () => {
    const f = fixture();
    expect(f.failovers.waiting()).toBe(false);
    f.failovers.record({ botId: "a", threadId: "a", from, to, resetsAt: null, at: NOW, why: "signed-out" });
    f.failovers.record({ botId: "b", threadId: "b", from, to, resetsAt: NOW + 2 * HOUR, at: NOW, meter: true });
    expect(f.failovers.waiting()).toBe(false);
    f.failovers.record({ botId: "c", threadId: "c", from, to, resetsAt: NOW + 2 * HOUR, at: NOW });
    expect(f.failovers.waiting()).toBe(true);
    f.at(NOW + 2 * HOUR + 1);
    expect(f.failovers.waiting()).toBe(false);
  });

  it("restoreReady isolates failing rows, restores idle threads without rechecking, and nextResetAt includes meter resets", () => {
    let rechecks = 0;
    const dir = mkdtempSync(join(tmpdir(), "omb-limit-failovers-"));
    dirs.push(dir);
    let now = NOW;
    const models = new Map<string, typeof from>([["broken", to], ["due", to], ["later", to], ["out", to], ["meter", to]]);
    const notes: string[] = [];
    const failovers = new LimitFailovers({
      file: join(dir, "limit-failovers.json"), now: () => now,
      blockedUntil: () => null, recheck: () => { rechecks++; },
      threadModel: (_botId, threadId) => models.get(threadId) ?? null,
      switchBack: (failover) => {
        if (failover.threadId === "broken") throw new Error("disk full");
        models.set(failover.threadId, failover.from);
        return true;
      },
      note: (_threadId, line) => notes.push(line), engineName: (engine) => engine,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      failovers.record({ botId: "b", threadId: "broken", from, to, resetsAt: NOW + HOUR, at: NOW });
      failovers.record({ botId: "b", threadId: "due", from, to, resetsAt: NOW + HOUR, at: NOW });
      failovers.record({ botId: "b", threadId: "later", from, to, resetsAt: NOW + 3 * HOUR, at: NOW });
      failovers.record({ botId: "b", threadId: "out", from, to, resetsAt: null, at: NOW, why: "signed-out" });
      failovers.record({ botId: "b", threadId: "meter", from, to, resetsAt: NOW + 30 * 60_000, at: NOW, meter: true });
      expect(failovers.nextResetAt()).toBe(NOW + 30 * 60_000);
      now = NOW + HOUR + 1;
      expect(failovers.restoreReady()).toBe(3);
      expect(errorSpy).toHaveBeenCalledOnce();
      expect(models.get("broken")).toEqual(to);
      expect(models.get("due")).toEqual(from);
      expect(models.get("out")).toEqual(from);
      expect(models.get("meter")).toEqual(from);
      expect(models.get("later")).toEqual(to);
      expect(rechecks).toBe(0);
      expect(failovers.nextResetAt()).toBe(NOW + 3 * HOUR);
      expect(notes).toHaveLength(3);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("nextResetAt waits for extended model holds and scheduler wakes when they expire", () => {
    vi.useFakeTimers();
    try {
      const dir = mkdtempSync(join(tmpdir(), "omb-limit-failovers-"));
      dirs.push(dir);
      let now = NOW, modelUntil: number | null = NOW + 2 * HOUR, current = to;
      vi.setSystemTime(now);
      const failovers = new LimitFailovers({
        file: join(dir, "limit-failovers.json"), now: () => now,
        blockedUntil: () => null, modelHeld: () => modelUntil !== null && modelUntil > now,
        modelHeldUntil: () => modelUntil,
        threadModel: () => current,
        switchBack: (failover) => { current = failover.from; return true; },
        note: () => {}, engineName: (engine) => engine,
      });
      const schedule = createFailoverRestoreScheduler({ restoreReady: () => failovers.restoreReady(), nextResetAt: () => failovers.nextResetAt(), now: () => now });
      failovers.record({ botId: "b", threadId: "t", from, to, resetsAt: NOW + HOUR, at: NOW });
      expect(failovers.nextResetAt()).toBe(NOW + 2 * HOUR);
      schedule();
      now = NOW + HOUR + 1;
      vi.advanceTimersByTime(HOUR + 1);
      expect(current).toEqual(to);
      now = NOW + 2 * HOUR;
      vi.advanceTimersByTime(HOUR - 1);
      expect(current).toEqual(from);
    } finally {
      vi.useRealTimers();
    }
  });
});
