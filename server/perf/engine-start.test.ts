import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { MCP_CLOCK_ENV, noteToolsListed, readMcpClock } from "../mcp-start-clock.ts";
import { claudeStartup, withMcpClock } from "../drivers/claude-startup.ts";
import { mcpStartsOf, parseStartMs, startStatsOf } from "./engine-start.ts";
import { perfLines, turnLine } from "./perf-report.ts";
import { createTurnTimings } from "./turn-timings.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-start-")); dirs.push(dir); return dir; };

describe("how a turn's engine got to its first token", () => {
  it("times the driver, the process's start, each tool server and the first token, from the person's message", () => {
    let clock = 1_800_000_000_000;
    const timings = createTurnTimings({ now: () => clock, botOf: () => "bot_1" });
    const emit = (event: Record<string, unknown>) => timings.noteEvent({ eventId: "e", provider: "claudeAgent", threadId: "thread_1", createdAt: "", turnId: "turn_1", ...event } as RuntimeEvent);
    timings.noteMessage("thread_1", { at: clock, role: "user", kind: "text" } as never);
    clock += 40;
    timings.noteSetup("thread_1", { total: 40 });
    clock += 60;
    emit({ type: "turn.started", engineStart: "cold" });
    clock += 900;
    emit({ type: "session.started", sessionId: "s", startup: { initMs: 880, mcp: [{ server: "agents", ms: 300 }, { server: "my server!", ms: 9 }, { server: "linear", ms: 700 }, { server: "github", ms: 650 }] } });
    clock += 1_000;
    emit({ type: "item.started", itemType: "tool", itemId: "t", title: "Read" });
    clock += 200;
    emit({ type: "content.delta", streamKind: "reasoning_text", delta: "…" });
    clock += 300;
    emit({ type: "turn.completed", ok: true });
    const [turn] = timings.recent();
    expect(turn!.start).toEqual({ how: "cold", driver: 60, init: 880, firstToken: 2_100, sendToFirstToken: 2_200, mcpSlowest: 700, mcp: { agents: 300, custom: 700 } });
    expect(turn!.ms.ttft).toBe(1_900);
    expect(timings.window().start).toMatchObject({ init: { p50: 880, n: 1 }, sendToFirstToken: { p50: 2_200 }, how: { cold: 1 }, mcp: { agents: { p50: 300 } } });
    expect(turnLine(turn!)).toContain("cold start: driver 60ms, init 880ms");
    expect(turnLine(turn!)).toContain("tools listed: agents 300ms, custom 700ms");
    expect(JSON.stringify(turn)).not.toContain("linear");
  });

  it("marks a prestarted or warm engine, which has no process start of its own", () => {
    let clock = 0;
    const timings = createTurnTimings({ now: () => clock });
    timings.noteEvent({ eventId: "e", provider: "claudeAgent", threadId: "t", createdAt: "", turnId: "u", type: "turn.started", engineStart: "prestarted" } as RuntimeEvent);
    clock += 700;
    timings.noteEvent({ eventId: "e", provider: "claudeAgent", threadId: "t", createdAt: "", turnId: "u", type: "content.delta", streamKind: "assistant_text", delta: "x" } as RuntimeEvent);
    timings.noteEvent({ eventId: "e", provider: "claudeAgent", threadId: "t", createdAt: "", turnId: "u", type: "turn.completed", ok: true } as RuntimeEvent);
    expect(timings.recent()[0]!.start).toEqual({ how: "prestarted", firstToken: 700 });
  });

  it("reads back only known steps and kinds", () => {
    expect(parseStartMs({ init: 12.4, how: "cold", path: "/x", mcp: { agents: 3, "/etc": 1, custom: -1 } })).toEqual({ init: 12, how: "cold", mcp: { agents: 3 } });
    expect(parseStartMs({ how: "hot" })).toBeUndefined();
    expect(mcpStartsOf([{ server: "browser", ms: 10 }, { server: "browser", ms: 30 }])).toEqual({ browser: 30 });
    expect(startStatsOf([{}, { start: { init: 5 } }])).toEqual({ init: { p50: 5, p95: 5, max: 5, n: 1 } });
  });

  it("shows the hour's starts in the plain report", () => {
    const hour = { turns: 1, failed: 0, phases: {}, setup: {}, start: { init: { p50: 800, p95: 800, max: 800, n: 1 }, how: { cold: 1 } }, slow: [], partial: false };
    const day = { turns: 0, failed: 0, slow: [], phases: {}, setup: {}, tools: [], retries: { n: 0, turns: 0, backoffMs: 0, why: {} }, limits: {}, failovers: 0 };
    expect(perfLines({ hour, day, live: [], limits: null, process: null } as never, [], "Recent").join("\n")).toContain("Engine start to first token: init p50 800ms");
  });
});

describe("the tool servers' start clock", () => {
  it("notes each server's first listing once and reads it back after the process's start", () => {
    const dir = join(tempDir(), "clock");
    noteToolsListed("phone", { [MCP_CLOCK_ENV]: dir }, () => 1_250);
    noteToolsListed("phone", { [MCP_CLOCK_ENV]: dir }, () => 9_999);
    noteToolsListed("../evil", { [MCP_CLOCK_ENV]: dir }, () => 1_000);
    noteToolsListed("agents", {}, () => 1_000);
    writeFileSync(join(dir, "junk.json"), "{");
    expect(readMcpClock(dir, 1_000)).toEqual([{ server: "phone", ms: 250 }]);
    expect(readMcpClock(join(dir, "missing"), 0)).toEqual([]);
  });

  it("names the folder in the process's environment, and leaves none behind once the process's own folder is gone", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/bin" };
    const dir = withMcpClock(env, "/private/x");
    expect(env[MCP_CLOCK_ENV]).toBe(dir);
    const gone = join(tempDir(), "removed", "mcp-clock");
    noteToolsListed("data", { [MCP_CLOCK_ENV]: gone });
    expect(readMcpClock(gone, 0)).toEqual([]);
    expect(withMcpClock({}, null)).toBeNull();
    expect(claudeStartup(1_000, null, () => 1_900)).toEqual({ initMs: 900 });
  });
});
