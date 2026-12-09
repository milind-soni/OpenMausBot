import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { DeepSeekAgentDriver } from "./deepseek.ts";
import { deepseekStepUsage, sumDeepSeekSteps, watchDeepSeekPromptTokens } from "./deepseek-usage.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const FAST = { times: 8, ms: 5 };
const frame = (...records: unknown[]) => zstdCompressSync(records.map((r) => JSON.stringify(r) + "\n").join(""),
  { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
const header = (id: string, parentSession?: string, isSeeded = false) =>
  ({ type: "session", version: 4, id, isSeeded, ...(parentSession ? { parentSession, origin: "subagent" } : {}) });
const start = (turn: number) => ({ type: "turn/start", data: { turn } });
const end = (turn: number) => ({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
const message = (turn: number, usage: object) => ({ type: "assistant/message", data: { turn, usage } });
const step = (turn: number, inputTokens: number, outputTokens = 1) => message(turn, { inputTokens, outputTokens });
const endSeed = { type: "session/end-seed", data: { inherited: true } };

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omb-dsh-usage-")); });
afterEach(async () => { await removeTempDir(root); });

function sessionLog(id: string): string {
  const dir = join(root, "sessions", "wd-abc", id);
  mkdirSync(dir, { recursive: true });
  return join(dir, "session.v4.jsonl.zstd");
}

describe("deepseekStepUsage", () => {
  it("includes cache reads and writes in input and counts an omitted cache read as zero", () => {
    expect(deepseekStepUsage(message(2, { inputTokens: 200, outputTokens: 40, cacheReadTokens: 1000, cacheWriteTokens: 5 })))
      .toEqual({ turn: 2, input: 1205, output: 40, cachedInput: 1000 });
    expect(deepseekStepUsage(step(2, 1200, 40))).toEqual({ turn: 2, input: 1200, output: 40, cachedInput: 0 });
  });

  it("ignores other records and usage it cannot read", () => {
    expect(deepseekStepUsage({ ...step(2, 10), type: "step/end" })).toBeNull();
    expect(deepseekStepUsage({ type: "assistant/message" })).toBeNull();
    expect(deepseekStepUsage(message(2, { inputTokens: 1 }))).toBeNull();
    expect(deepseekStepUsage(message(2, { inputTokens: "9", outputTokens: 1 }))).toBeNull();
    expect(deepseekStepUsage(step(2, 1, -1))).toBeNull();
  });
});

describe("sumDeepSeekSteps", () => {
  it("is null when no call reported a token", () => {
    expect(sumDeepSeekSteps([deepseekStepUsage(step(0, 0, 0))!])).toBeNull();
    expect(sumDeepSeekSteps([])).toBeNull();
  });
});

describe("watchDeepSeekPromptTokens", () => {
  it("decompresses consecutive frames together and reads the header from a partial batch", () => {
    const first = header("main");
    const next = { type: "user/message", data: { text: randomBytes(8192).toString("hex") } };
    const frames = Buffer.concat([frame(first), frame(next)]);
    expect(zstdDecompressSync(frames).toString()).toBe(JSON.stringify(first) + "\n" + JSON.stringify(next) + "\n");
    expect(() => zstdDecompressSync(frames.subarray(0, -1))).toThrow();
    const prefix = frames.subarray(0, 4096);
    expect(() => zstdDecompressSync(prefix)).toThrow();
    expect(zstdDecompressSync(prefix, { finishFlush: constants.ZSTD_e_flush }).toString().split("\n")[0]).toBe(JSON.stringify(first));
  });

  it("starts at this prompt's first turn/start and waits for its own turn/end", async () => {
    const log = sessionLog("main");
    writeFileSync(log, Buffer.concat([frame(header("main")), frame(start(1), step(1, 9000))]));
    const check = await watchDeepSeekPromptTokens(root, "main", FAST);
    appendFileSync(log, frame(step(2, 7000), step(1, 8000), end(1)));
    const [usage] = await Promise.all([check({}), delay(10).then(() => {
      appendFileSync(log, frame(start(2), step(2, 20, 2), step(1, 6000), end(1)));
      return delay(10).then(() => appendFileSync(log, frame(step(2, 30, 3), end(2), start(3), step(3, 5000))));
    })]);
    expect(usage).toEqual({ input: 50, output: 5, cachedInput: 0, contextTokens: 33 });
  });

  it("retries a partial last frame from its boundary", async () => {
    const log = sessionLog("main");
    writeFileSync(log, frame(header("main")));
    const check = await watchDeepSeekPromptTokens(root, "main", FAST);
    const last = frame(step(1, 90, 7), end(1));
    appendFileSync(log, Buffer.concat([frame(start(1), step(1, 10, 3)), last.subarray(0, -1)]));
    const [usage] = await Promise.all([check({}), delay(15).then(() => appendFileSync(log, last.subarray(-1)))]);
    expect(usage).toEqual({ input: 100, output: 10, cachedInput: 0, contextTokens: 97 });
  });

  it("returns null when the last frame stays incomplete", async () => {
    const log = sessionLog("main");
    writeFileSync(log, frame(header("main")));
    const check = await watchDeepSeekPromptTokens(root, "main", FAST);
    appendFileSync(log, Buffer.concat([frame(start(1), step(1, 20)), frame(end(1)).subarray(0, -1)]));
    expect(await check({})).toBeNull();
  });

  it("reads a session whose log first appears with this prompt", async () => {
    const check = await watchDeepSeekPromptTokens(root, "new-session", FAST);
    writeFileSync(sessionLog("new-session"), Buffer.concat([frame(header("new-session")), frame(start(1), step(1, 30, 3), end(1))]));
    expect(await check({})).toEqual({ input: 30, output: 3, cachedInput: 0, contextTokens: 33 });
  });

  it("uses the appended messages when the log has no turn/start", async () => {
    const log = sessionLog("main");
    writeFileSync(log, frame(header("main")));
    const check = await watchDeepSeekPromptTokens(root, "main", FAST);
    appendFileSync(log, frame(step(1, 10), step(2, 20), end(2)));
    expect(await check({})).toEqual({ input: 30, output: 2, cachedInput: 0, contextTokens: 21 });
  });

  it("counts only new calls in this session's subagents and their descendants", async () => {
    const log = sessionLog("main"), reused = sessionLog("reused"), idle = sessionLog("idle");
    writeFileSync(log, frame(header("main")));
    const history = { type: "tool/result", data: { text: randomBytes(8192).toString("hex") } };
    writeFileSync(reused, Buffer.concat([frame(header("reused", "main", true)), frame(history, step(1, 7000), endSeed, step(1, 6000))]));
    writeFileSync(idle, frame(header("idle", "main")));
    const check = await watchDeepSeekPromptTokens(root, "main", FAST);
    appendFileSync(reused, frame(step(2, 40, 4)));
    writeFileSync(sessionLog("new-sub"), Buffer.concat([frame(header("new-sub", "main", true)), frame(step(2, 100), endSeed, step(1, 50, 5))]));
    writeFileSync(sessionLog("grandchild"), Buffer.concat([frame(header("grandchild", "new-sub")), frame(step(1, 60, 6))]));
    writeFileSync(sessionLog("active-grandchild"), Buffer.concat([frame(header("active-grandchild", "idle")), frame(step(1, 70, 7))]));
    writeFileSync(sessionLog("other-sub"), Buffer.concat([frame(header("other-sub", "other-main")), frame(step(2, 8000))]));
    writeFileSync(sessionLog("seeding"), Buffer.concat([frame(header("seeding", "main", true)), frame(step(2, 9000))]));
    appendFileSync(log, frame(start(2), step(2, 100, 10), end(2)));
    expect(await check({})).toEqual({ input: 320, output: 32, cachedInput: 0, contextTokens: 110 });
  });

  it("counts the main turn and other subagents while one subagent is still writing a frame", async () => {
    const log = sessionLog("main"), partial = sessionLog("partial");
    writeFileSync(log, frame(header("main")));
    writeFileSync(partial, frame(header("partial", "main")));
    const check = await watchDeepSeekPromptTokens(root, "main", FAST);
    appendFileSync(partial, Buffer.concat([frame(step(1, 8000)), frame(step(1, 9000)).subarray(0, -1)]));
    writeFileSync(sessionLog("ready"), Buffer.concat([frame(header("ready", "main")), frame(step(1, 40, 4))]));
    appendFileSync(log, frame(start(1), step(1, 100, 10), end(1)));
    expect(await check({})).toEqual({ input: 140, output: 14, cachedInput: 0, contextTokens: 110 });
  });

  it("answers null at once for a bad session id or a missing log", async () => {
    const started = Date.now();
    sessionLog("main");
    expect(await (await watchDeepSeekPromptTokens(root, "../main"))({})).toBeNull();
    expect(await (await watchDeepSeekPromptTokens(root, "missing"))({})).toBeNull();
    expect(await (await watchDeepSeekPromptTokens(root, "main"))({})).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  // A file link needs a privilege Windows runners lack.
  it.skipIf(process.platform === "win32")("never reads a log through a link", async () => {
    const log = sessionLog("main"), outside = join(root, "outside.zstd");
    writeFileSync(outside, frame(start(1), step(1, 100), end(1)));
    const check = await watchDeepSeekPromptTokens(root, "main");
    symlinkSync(outside, log);
    const started = Date.now();
    expect(await check({})).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("DeepSeek turns", () => {
  let instance: ProviderInstance | undefined;
  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });
  afterEach(async () => {
    await instance?.dispose();
    instance = undefined;
  });

  const run = async (environment: Record<string, string>, answered?: (driver: ProviderInstance, recorder: ReturnType<typeof recordEvents>) => Promise<void>) => {
    const steps = join(root, "steps.json"), sub = join(root, "sub.json");
    writeFileSync(steps, JSON.stringify([
      { inputTokens: 800, outputTokens: 60, cacheReadTokens: 12000 },
      { inputTokens: 400, outputTokens: 90, cacheReadTokens: 12800 },
    ]));
    writeFileSync(sub, JSON.stringify([{ inputTokens: 15, outputTokens: 5, cacheWriteTokens: 5 }]));
    const model = "deepseek-official/deepseek-v4-flash";
    instance = await DeepSeekAgentDriver.create({
      instanceId: "dsh-usage", displayName: undefined, enabled: true,
      environment: {
        HOME: root, USERPROFILE: root, DSH_HOME: root, DEEPSEEK_API_KEY: "fixture-only", FAKE_ACP_MODE: "dsh-log",
        FAKE_ACP_MODELS: '["deepseek-official","deepseek-v4-flash"]\n',
        FAKE_ACP_DSH_STEPS_FILE: steps, FAKE_ACP_DSH_SUBAGENT_STEPS_FILE: sub, ...environment,
      },
      config: { cli: FAKE_CLI, fullAuto: false, workspace: root },
    });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-dsh-usage", text: "hi", model });
    await answered?.(instance, recorder);
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    return { completed, events: recorder.events, usage: recorder.events.filter((event) => event.type === "thread.token-usage.updated") };
  };

  it("reports the log's tokens last and keeps dsh's usage_update for the context meter", async () => {
    const { usage, events, completed } = await run({});
    expect(completed).toMatchObject({ ok: true });
    expect(usage).toHaveLength(2);
    expect(usage[0]).toMatchObject({ contextTokens: 13101, contextWindow: 262144 });
    expect(usage[1]).toMatchObject({ input: 26020, output: 155, cachedInput: 24800 });
    expect(usage[1]?.contextTokens).toBeUndefined();
    expect(events.indexOf(usage[1]!)).toBeLessThan(events.indexOf(completed));
  });

  it("uses the main session's last call for the meter when dsh sent no usage_update", async () => {
    const { usage } = await run({ FAKE_ACP_DSH_USAGE_UPDATE: "0" });
    expect(usage.at(-1)).toMatchObject({ input: 26020, output: 155, cachedInput: 24800, contextTokens: 13290 });
  });

  it("books nothing after a turn stopped while its log was being read", async () => {
    const { usage, events, completed } = await run({ FAKE_ACP_DSH_TURN_ENDED: "0" }, async (driver, recorder) => {
      await recorder.until((event) => event.type === "thread.token-usage.updated");
      await driver.adapter.stopAll();
      await recorder.until((event) => event.type === "turn.completed");
      await delay(2500);
    });
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ contextTokens: 13101, input: 0, output: 0 });
    expect(events.indexOf(usage[0]!)).toBeLessThan(events.indexOf(completed));
  });
});
