import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { KimiAgentDriver } from "./kimi.ts";
import { kimiStepUsage, sumKimiSteps, watchKimiPromptTokens } from "./kimi-usage.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const FAST = { times: 4, ms: 5 };

// Lines as Kimi Code 2.8.1 writes them to agents/<agent>/wire.jsonl (its step.end and turn.ended records).
const stepEnd = (turnId: number, step: number, usage: Record<string, number>, agentId = "main") => JSON.stringify({
  type: "context.append_loop_event", agentId,
  event: { type: "step.end", uuid: `u-${turnId}-${step}`, turnId: String(turnId), step, finishReason: "stop", usage, messageId: "m" },
  time: 1,
}) + "\n";
const turnEnded = (turnId: number) => JSON.stringify({ type: "turn.ended", agentId: "main", turnId, reason: "completed", durationMs: 9, time: 2 }) + "\n";
const other = JSON.stringify({ type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "0", part: { type: "text", text: "hi" } } }) + "\n";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omb-kimi-usage-")); });
afterEach(async () => { await removeTempDir(root); });

function agentLog(sessionId: string, agent = "main"): string {
  const dir = join(root, "sessions", "wd-abc", sessionId, "agents", agent);
  mkdirSync(dir, { recursive: true });
  return join(dir, "wire.jsonl");
}

describe("kimiStepUsage", () => {
  it("adds the cache read back into input, and leaves the cache unknown when Kimi has none", () => {
    expect(kimiStepUsage(JSON.parse(stepEnd(0, 1, { inputOther: 200, output: 40, inputCacheRead: 1000, inputCacheCreation: 5 }))))
      .toEqual({ turnId: "0", input: 1205, output: 40, cachedInput: 1000 });
    expect(kimiStepUsage(JSON.parse(stepEnd(0, 1, { inputOther: 1200, output: 40, inputCacheCreation: 0 }))))
      .toEqual({ turnId: "0", input: 1200, output: 40, cachedInput: undefined });
  });

  it("ignores other records and a usage it cannot read", () => {
    expect(kimiStepUsage(JSON.parse(other))).toBeNull();
    expect(kimiStepUsage(JSON.parse(turnEnded(0)))).toBeNull();
    expect(kimiStepUsage({ type: "context.append_loop_event", event: { type: "step.end", turnId: "0" } })).toBeNull();
    expect(kimiStepUsage({ type: "context.append_loop_event", event: { type: "step.end", usage: { inputOther: "9", output: 1 } } })).toBeNull();
  });
});

describe("sumKimiSteps", () => {
  it("is null when every call reported zero, as Kimi records a provider that gave no usage", () => {
    expect(sumKimiSteps([{ turnId: "0", input: 0, output: 0, cachedInput: 0 }])).toBeNull();
    expect(sumKimiSteps([])).toBeNull();
  });

  it("drops the cached count once one call has none", () => {
    expect(sumKimiSteps([
      { turnId: "0", input: 100, output: 10, cachedInput: 50 },
      { turnId: "0", input: 120, output: 12, cachedInput: undefined },
    ])).toEqual({ input: 220, output: 22 });
  });
});

describe("watchKimiPromptTokens", () => {
  it("sums only the steps the prompt appended, for the turn the main agent ended", async () => {
    const log = agentLog("sess-1");
    writeFileSync(log, stepEnd(0, 1, { inputOther: 9999, output: 9999, inputCacheRead: 0, inputCacheCreation: 0 }) + turnEnded(0));
    const check = await watchKimiPromptTokens(root, "sess-1", FAST);
    appendFileSync(log, other
      + stepEnd(1, 1, { inputOther: 300, output: 20, inputCacheRead: 1000, inputCacheCreation: 0 })
      + stepEnd(1, 2, { inputOther: 50, output: 30, inputCacheRead: 1300, inputCacheCreation: 0 })
      + turnEnded(1));
    expect(await check({ stopReason: "end_turn" })).toEqual({ input: 2650, output: 50, cachedInput: 2300, contextTokens: 1380 });
  });

  it("counts a subagent's calls, including a subagent this prompt started", async () => {
    const log = agentLog("sess-2");
    const sub = agentLog("sess-2", "sub-a");
    writeFileSync(sub, stepEnd(0, 1, { inputOther: 7777, output: 7777, inputCacheRead: 0, inputCacheCreation: 0 }, "sub-a"));
    const check = await watchKimiPromptTokens(root, "sess-2", FAST);
    appendFileSync(sub, stepEnd(0, 2, { inputOther: 40, output: 4, inputCacheRead: 0, inputCacheCreation: 0 }, "sub-a"));
    writeFileSync(agentLog("sess-2", "sub-b"), stepEnd(0, 1, { inputOther: 60, output: 6, inputCacheRead: 0, inputCacheCreation: 0 }, "sub-b"));
    appendFileSync(log, stepEnd(0, 1, { inputOther: 100, output: 10, inputCacheRead: 0, inputCacheCreation: 0 }) + turnEnded(0));
    expect(await check({ stopReason: "end_turn" })).toEqual({ input: 200, output: 20, cachedInput: 0, contextTokens: 110 });
  });

  it("reads a session whose log first appears with this prompt", async () => {
    mkdirSync(join(root, "sessions"), { recursive: true });
    const check = await watchKimiPromptTokens(root, "sess-new", FAST);
    writeFileSync(agentLog("sess-new"), stepEnd(0, 1, { inputOther: 10, output: 2, inputCacheRead: 0, inputCacheCreation: 0 }) + turnEnded(0));
    expect(await check({ stopReason: "end_turn" })).toMatchObject({ input: 10, output: 2 });
  });

  it("still counts the appended steps when the turn's end is not in the log yet", async () => {
    const log = agentLog("sess-3");
    writeFileSync(log, "");
    const check = await watchKimiPromptTokens(root, "sess-3", FAST);
    appendFileSync(log, stepEnd(4, 1, { inputOther: 10, output: 2, inputCacheRead: 0, inputCacheCreation: 0 }) + "{\"type\":\"turn.en");
    expect(await check({ stopReason: "cancelled" })).toMatchObject({ input: 10, output: 2 });
  });

  it("answers null at once with no log or a bad session id", async () => {
    const started = Date.now();
    expect(await (await watchKimiPromptTokens(join(root, "missing"), "sess-4"))({})).toBeNull();
    expect(await (await watchKimiPromptTokens(root, "../sess-4"))({})).toBeNull();
    mkdirSync(join(root, "sessions"), { recursive: true });
    expect(await (await watchKimiPromptTokens(root, "sess-4"))({})).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  // A file link needs a privilege Windows runners lack.
  it.skipIf(process.platform === "win32")("never reads a log through a link", async () => {
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, stepEnd(0, 1, { inputOther: 10, output: 2, inputCacheRead: 0, inputCacheCreation: 0 }) + turnEnded(0));
    mkdirSync(join(root, "sessions", "wd-abc", "sess-5", "agents", "main"), { recursive: true });
    const check = await watchKimiPromptTokens(root, "sess-5", FAST);
    symlinkSync(outside, join(root, "sessions", "wd-abc", "sess-5", "agents", "main", "wire.jsonl"));
    expect(await check({})).toBeNull();
  });
});

describe("Kimi turns", () => {
  let instance: ProviderInstance | undefined;
  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });
  afterEach(async () => {
    await instance?.dispose();
    instance = undefined;
  });

  const run = async (environment: Record<string, string>, answered?: (instance: ProviderInstance, recorder: ReturnType<typeof recordEvents>) => Promise<void>) => {
    const kimiHome = join(root, "kimi-home");
    mkdirSync(join(kimiHome, "credentials"), { recursive: true });
    writeFileSync(join(kimiHome, "credentials", "kimi-code.json"), JSON.stringify({ access_token: "fake", refresh_token: "fake" }));
    const steps = join(root, "steps.json");
    writeFileSync(steps, JSON.stringify([
      { inputOther: 800, output: 60, inputCacheRead: 12000, inputCacheCreation: 0 },
      { inputOther: 400, output: 90, inputCacheRead: 12800, inputCacheCreation: 0 },
    ]));
    instance = await KimiAgentDriver.create({
      instanceId: "kimi-usage",
      displayName: undefined,
      environment: { HOME: root, KIMI_CODE_HOME: kimiHome, FAKE_ACP_MODE: "kimi-log", FAKE_ACP_KIMI_STEPS_FILE: steps, ...environment },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-kimi-usage", text: "hi" });
    await answered?.(instance, recorder);
    await recorder.until((event) => event.type === "turn.completed");
    const completedAt = recorder.events.findIndex((event) => event.type === "turn.completed");
    const usage = recorder.events.filter((event) => event.type === "thread.token-usage.updated");
    recorder.stop();
    return { usage, completedAt, events: recorder.events };
  };

  it("reports the tokens in Kimi's session log last, after the usage_update that came with the turn", async () => {
    const { usage, events, completedAt } = await run({});
    expect(usage.at(-1)).toMatchObject({ input: 26000, output: 150, cachedInput: 24800 });
    expect(usage.at(-1)).not.toHaveProperty("contextTokens", expect.any(Number));
    // Kimi's own context reading stays the meter's.
    expect(usage.some((event) => (event as { contextTokens?: number }).contextTokens === 13101)).toBe(true);
    expect(events.indexOf(usage.at(-1)!)).toBeLessThan(completedAt);
  });

  it("falls back to the last call's size for the meter when Kimi sent no usage_update in time", async () => {
    const { usage } = await run({ FAKE_ACP_KIMI_USAGE_UPDATE: "0" });
    expect(usage.at(-1)).toMatchObject({ input: 26000, output: 150, cachedInput: 24800, contextTokens: 13290 });
  });

  it("books nothing after a turn that was stopped while its log was read", async () => {
    const { events, completedAt } = await run({ FAKE_ACP_KIMI_TURN_ENDED: "0" }, async (kimi, recorder) => {
      // Kimi's usage_update follows its answer, so the log is being read by now.
      await recorder.until((event) => event.type === "thread.token-usage.updated");
      const stoppedAt = Date.now();
      await kimi.adapter.stopAll();
      await recorder.until((event) => event.type === "turn.completed");
      // The log never ends the turn, so the read runs out its whole wait after the stop.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, 2_500 - (Date.now() - stoppedAt))));
    });
    expect(completedAt).toBeGreaterThan(-1);
    expect(events.slice(completedAt).some((event) => event.type === "thread.token-usage.updated")).toBe(false);
  });
});
