import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ledgerCost } from "./model-prices.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import {
  appendUsage,
  completedTurnRows,
  createSessionTurnModels,
  flushUsageLedger,
  isOnPlanRow,
  openCodeBilling,
  openCodeTurnBilling,
  parseUsageRange,
  readUsage,
  summarizeUsage,
  triggerKey,
  triggerLabel,
  usageCsv,
  usageFileFor,
  usageRecordOf,
  usageRows,
  USAGE_GROUPINGS,
  type UsageRow,
} from "./usage-ledger.ts";
import { summarizeInsights } from "./usage-insights.ts";

function row(overrides: Partial<UsageRow> = {}): Omit<UsageRow, "at"> & { at?: string } {
  return {
    botId: "b1",
    botName: "Scout",
    threadId: "t1",
    instanceId: "claude",
    driverKind: "claudeAgent",
    model: "claude-sonnet-5",
    input: 1200,
    output: 300,
    cachedInput: 900,
    costUsd: 0.012,
    trigger: { kind: "user", email: "ada@example.test", label: "Ada's laptop" },
    ...overrides,
  };
}

describe("usage ledger files", () => {
  let dataDir: string;
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-usage-")); });
  afterEach(async () => { await removeTempDir(dataDir); });

  it("appends one private row per turn into the month's file and reads it back in order", async () => {
    appendUsage(dataDir, row({ at: "2026-09-03T10:00:00.000Z" }));
    appendUsage(dataDir, row({ at: "2026-09-03T11:00:00.000Z", botId: "b2", botName: "Clerk", costUsd: null }));
    appendUsage(dataDir, row({ at: "2026-10-01T00:00:00.000Z", botId: "b3", botName: "Later" }));
    await flushUsageLedger(dataDir);
    const september = usageFileFor(dataDir, new Date("2026-09-15T00:00:00Z"));
    expect(september.endsWith(join("usage", "2026-09.jsonl"))).toBe(true);
    expect(readFileSync(september, "utf8").trim().split("\n")).toHaveLength(2);
    if (process.platform !== "win32") {
      expect(statSync(september).mode & 0o777).toBe(0o600);
      expect(statSync(join(dataDir, "usage")).mode & 0o777).toBe(0o700);
    }
    const rows = await readUsage(dataDir, { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-10-31T23:59:59Z") });
    expect(rows.map((r) => r.botId)).toEqual(["b1", "b2", "b3"]);
    expect(rows[1]!.costUsd).toBeNull();
    expect(rows[0]!.costSource).toBe("reported");
    expect(rows[1]).not.toHaveProperty("costSource");
  });

  it("carries the prompt byte split when present and drops malformed values", async () => {
    appendUsage(dataDir, row({ at: "2026-09-03T10:00:00.000Z", promptBytes: { stable: 21_396, volatile: 8_102 } }));
    appendUsage(dataDir, row({ at: "2026-09-03T11:00:00.000Z", promptBytes: { stable: -4, volatile: "big" } as unknown as { stable: number; volatile: number } }));
    await flushUsageLedger(dataDir);
    const rows = await readUsage(dataDir, { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") });
    expect(rows[0]!.promptBytes).toEqual({ stable: 21_396, volatile: 8_102 });
    expect(rows[1]).not.toHaveProperty("promptBytes");
  });

  it("stores an estimate as such, and drops a label that has no cost behind it", async () => {
    appendUsage(dataDir, row({ at: "2026-09-03T10:00:00.000Z", costUsd: 0.25, costSource: "estimated" }));
    appendUsage(dataDir, row({ at: "2026-09-03T11:00:00.000Z", costUsd: null, costSource: "estimated" }));
    await flushUsageLedger(dataDir);
    const rows = await readUsage(dataDir, { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") });
    expect(rows[0]).toMatchObject({ costUsd: 0.25, costSource: "estimated" });
    expect(rows[1]!.costUsd).toBeNull();
    expect(rows[1]).not.toHaveProperty("costSource");
  });

  it("persists subscription, metered or local billing without altering costSource and resolves row plan state", async () => {
    appendUsage(dataDir, row({ at: "2026-09-03T10:00:00.000Z", billing: "subscription", costSource: "reported" }));
    appendUsage(dataDir, row({ at: "2026-09-03T11:00:00.000Z", billing: "metered" }));
    appendUsage(dataDir, row({ at: "2026-09-03T12:00:00.000Z", billing: "local" }));
    appendUsage(dataDir, row({ at: "2026-09-03T13:00:00.000Z", billing: "other" as UsageRow["billing"] }));
    await flushUsageLedger(dataDir);
    const rows = await readUsage(dataDir, { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") });
    expect(rows[0]).toMatchObject({ billing: "subscription", costSource: "reported" });
    expect(rows[1]).toMatchObject({ billing: "metered", costSource: "reported" });
    expect(rows[2]).toMatchObject({ billing: "local", costSource: "reported" });
    expect(rows[3]).not.toHaveProperty("billing");

    const cache = new Map<string, boolean>();
    const asked: string[] = [];
    const onPlan = (id: string) => { asked.push(id); return id === "claude"; };
    expect(isOnPlanRow({ instanceId: "openai", billing: "subscription" }, onPlan, cache)).toBe(true);
    expect(isOnPlanRow({ instanceId: "claude", billing: "metered" }, onPlan, cache)).toBe(false);
    expect(isOnPlanRow({ instanceId: "local", billing: "local" }, onPlan, cache)).toBe(false);
    expect(isOnPlanRow({ instanceId: "claude" }, onPlan, cache)).toBe(true);
    expect(isOnPlanRow({ instanceId: "claude" }, onPlan, cache)).toBe(true);
    expect(asked).toEqual(["claude"]);
  });

  it("books OpenCode Go models as subscription and its other models as metered", () => {
    expect(openCodeBilling({ driverKind: "opencodeGo", model: "opencode-go/kimi-k2.5" })).toBe("subscription");
    expect(openCodeBilling({ driverKind: "opencodeGo", model: "typed::opencode-go/glm-5" })).toBe("subscription");
    expect(openCodeBilling({ driverKind: "opencodeGo", model: "opencode/grok-code" })).toBe("metered");
    expect(openCodeBilling({ driverKind: "opencodeGo", model: "anthropic/claude-sonnet-4-5" })).toBe("metered");
    expect(openCodeBilling({ driverKind: "opencodeGo", model: "typed::openrouter/qwen/qwen3-coder" })).toBe("metered");
    expect(openCodeBilling({ driverKind: "opencodeGo", model: "unknown" })).toBeUndefined();
    expect(openCodeBilling({ driverKind: "opencodeGo", model: "" })).toBeUndefined();
    expect(openCodeBilling({ driverKind: "codex", model: "opencode-go/kimi-k2.5" })).toBeUndefined();

    const at = "2026-09-03T10:00:00.000Z";
    const turns = [row({ at, driverKind: "opencodeGo", instanceId: "opencode", model: "opencode-go/kimi-k2.5", costUsd: 0.3 }),
      row({ at, driverKind: "opencodeGo", instanceId: "opencode", model: "anthropic/claude-sonnet-4-5", costUsd: 0.5 })]
      .map((turn) => ({ ...turn, at, billing: openCodeBilling(turn) }));
    expect(summarizeInsights(turns, { from: "2026-09-03", to: "2026-09-03" }, "UTC").totals).toMatchObject({ billedCostUsd: 0.5, planCostUsd: 0.3 });
  });

  it("bills an OpenCode turn by the engine and model that actually ran it", () => {
    const chosen = { driverKind: "opencodeGo", instanceId: "opencode", model: "opencode-go/kimi-k2.5" };
    expect(openCodeTurnBilling(chosen, { instanceId: "opencode", turnId: "t2" }).billing).toBe("subscription");
    expect(openCodeTurnBilling(chosen, { instanceId: "opencode", turnId: "t2" }, { instanceId: "opencode", turnId: "t1", model: "opencode/grok-code" }).billing).toBe("subscription");
    expect(openCodeTurnBilling(chosen, { instanceId: "opencode", turnId: "t2" }, { instanceId: "opencode", turnId: "t2", model: "opencode/grok-code" }).billing).toBe("metered");
    expect(openCodeTurnBilling(chosen, { instanceId: "codex", turnId: "t2" }).billing).toBe("metered");
    expect(openCodeTurnBilling(chosen, { instanceId: "codex", turnId: "t2", billing: "subscription" }).billing).toBe("subscription");
    expect(openCodeTurnBilling({ ...chosen, driverKind: "codex", instanceId: "codex" }, { instanceId: "codex", turnId: "t2" }).billing).toBeUndefined();
  });

  it("prices the single OpenCode row from the matching session without replacing model shares", () => {
    const booked = { botId: "b1", botName: "Scout", threadId: "th1", instanceId: "opencode", driverKind: "opencodeGo", trigger: { kind: "owner" as const } };
    const saved = "opencode-go/kimi-k2.5", actual = "opencode/grok-code";
    const prices = {
      [saved]: { inputPerMillion: 1, outputPerMillion: 0 },
      [actual]: { inputPerMillion: 4, outputPerMillion: 0 },
    };
    const ran = { instanceId: booked.instanceId, turnId: "t2" };
    const models = createSessionTurnModels();
    const tokens = { input: 1_000_000, output: 0 };
    const price = (report: typeof ran, shares = false) => {
      models.note(booked.threadId, { ...report, model: actual });
      const billed = models.billed(booked, ran, () => undefined);
      const turn = shares ? { modelUsage: { [saved]: { ...tokens, costUsd: null } } } : {};
      const [row] = completedTurnRows(booked, saved, tokens, turn, billed);
      return ledgerCost(row, { prices, currency: "USD" }).costUsd;
    };
    expect(price(ran)).toBe(4);
    expect(price({ ...ran, turnId: "t1" })).toBe(1);
    expect(price({ ...ran, instanceId: "other" })).toBe(1);
    expect(price(ran, true)).toBe(1);
  });

  it("bills a completed turn's rows from what its session said, once, and asks the engine's billing for every row", () => {
    const chosen = { botId: "b1", botName: "Scout", threadId: "th1", instanceId: "opencode", driverKind: "opencodeGo", trigger: { kind: "owner" as const } };
    const models = createSessionTurnModels(), asked: string[] = [];
    const snapshot = (instanceId: string) => { asked.push(instanceId); return undefined; };
    models.note("th1", { instanceId: "opencode", turnId: "t2", model: "opencode/grok-code" });
    models.note("other", { instanceId: "opencode", turnId: "t2", model: "opencode/grok-code" });
    const billed = models.billed(chosen, { instanceId: "opencode", turnId: "t2" }, snapshot);
    expect(asked).toEqual([]);
    expect(billed("opencode-go/kimi-k2.5", true)).toEqual({ model: "opencode/grok-code", billing: "metered" });
    expect(billed("opencode-go/kimi-k2.5")).toEqual({ billing: "subscription" });
    expect(billed("unknown")).toEqual({});
    expect(asked).toEqual(["opencode", "opencode", "opencode"]);
    expect(models.billed(chosen, { instanceId: "opencode", turnId: "t2" }, snapshot)("opencode-go/kimi-k2.5", true), "what the session said is taken once").toEqual({ billing: "subscription" });
    expect(models.billed({ ...chosen, threadId: "other" }, { instanceId: "opencode", turnId: "t3" }, snapshot)("opencode-go/kimi-k2.5", true), "another turn's word").toEqual({ billing: "subscription" });
    expect(models.billed(chosen, { instanceId: "codex" }, () => "subscription")("opencode-go/kimi-k2.5")).toEqual({ billing: "subscription" });
    expect(models.billed({ ...chosen, driverKind: "codex" }, { instanceId: "opencode" }, snapshot)("gpt-5")).toEqual({});
  });

  it("answers what a session said of one turn, until that turn is billed", () => {
    const chosen = { botId: "b1", botName: "Scout", threadId: "th1", instanceId: "opencode", driverKind: "opencodeGo", trigger: { kind: "owner" as const } };
    const models = createSessionTurnModels(), said = { instanceId: "opencode", turnId: "t2", model: "opencode/grok-code" };
    models.note("th1", said);
    expect(models.of("th1", "t2")).toEqual(said);
    expect(models.of("th1", "t1")).toBeUndefined();
    expect(models.of("other", "t2")).toBeUndefined();
    models.billed(chosen, { instanceId: "opencode", turnId: "t2" }, () => undefined);
    expect(models.of("th1", "t2")).toBeUndefined();
  });

  it("gives a completed turn a row for each model reported, or one for its own model, each made as it is asked for", () => {
    const booked = { botId: "b1", botName: "Scout", threadId: "th1", instanceId: "opencode", driverKind: "opencodeGo", trigger: { kind: "owner" as const }, turnId: "t2" };
    const calls: string[] = [];
    const billed = (model: string, session = false) => { calls.push(`${model}:${session}`); return model === "a/x" ? { billing: "metered" as const } : {}; };
    const shares = completedTurnRows(booked, "fallback", { input: 9 }, { modelUsage: { "a/x": { input: 1, output: 2, cachedInput: 3, costUsd: 0.1 }, "b/y": { input: 4, output: 5, costUsd: null } }, cost: 7 }, billed);
    expect(calls).toEqual([]);
    const first = shares.next().value;
    expect(calls, "the second row is not made before the first is taken").toEqual(["a/x:false"]);
    expect(first).toEqual({ ...booked, model: "a/x", billing: "metered", input: 1, output: 2, cachedInput: 3, costUsd: 0.1 });
    expect(Object.keys(first!)).toEqual([...Object.keys(booked), "model", "billing", "input", "output", "cachedInput", "costUsd"]);
    const rest = [...shares];
    expect(rest).toEqual([{ ...booked, model: "b/y", input: 4, output: 5, cachedInput: undefined, costUsd: null }]);
    expect(Object.keys(rest[0]!)).toContain("cachedInput");
    expect(calls).toEqual(["a/x:false", "b/y:false"]);
    expect([...completedTurnRows(booked, "fallback", { input: 9 }, { modelUsage: {}, cost: 7 }, billed)], "an empty report books nothing").toEqual([]);

    calls.length = 0;
    expect([...completedTurnRows(booked, "a/x", { input: 9, output: 8, cachedInput: 2 }, { cost: 7 }, billed)])
      .toEqual([{ ...booked, model: "a/x", billing: "metered", input: 9, output: 8, cachedInput: 2, costUsd: 7 }]);
    expect(calls, "the turn's own model may be the one its session reported").toEqual(["a/x:true"]);
    const bare = [...completedTurnRows(booked, "fallback", undefined, {}, billed)];
    expect(bare).toEqual([{ ...booked, model: "fallback", input: 0, output: 0, costUsd: null }]);
    expect(Object.keys(bare[0]!)).not.toContain("cachedInput");
  });

  it("filters by time, skips torn lines and foreign rows, and never stores a negative or fractional token", async () => {
    appendUsage(dataDir, row({ at: "2026-09-03T10:00:00.000Z", input: -5, output: 12.7, cachedInput: Number.NaN, costUsd: -1 }));
    await flushUsageLedger(dataDir);
    const file = usageFileFor(dataDir, new Date("2026-09-03T00:00:00Z"));
    writeFileSync(file, readFileSync(file, "utf8") + '{"at":"2026-09-04T00:00:00.000Z","botId":"x"' + "\n" + JSON.stringify({ unrelated: true }) + "\n", { flag: "w" });
    const rows = await readUsage(dataDir, { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ input: 0, output: 12, cachedInput: 0, costUsd: null });
    expect(await readUsage(dataDir, { from: new Date("2026-09-04T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") })).toHaveLength(0);
  });

  it("keeps a full disk or a missing directory from failing the turn", async () => {
    appendUsage(join(dataDir, "missing-file-as-dir"), row());
    writeFileSync(join(dataDir, "blocked"), "not a directory");
    appendUsage(join(dataDir, "blocked"), row());
    await expect(flushUsageLedger(join(dataDir, "blocked"))).resolves.toBeUndefined();
    expect(existsSync(join(dataDir, "blocked", "usage"))).toBe(false);
  });

  it("hands out the row it writes, so a report on a turn never disagrees with the file", async () => {
    const dirty = row({ at: "2026-09-03T10:00:00.000Z", input: -5, output: 12.7, cachedInput: Number.NaN, costUsd: -1, billing: "other" as UsageRow["billing"] });
    appendUsage(dataDir, dirty);
    await flushUsageLedger(dataDir);
    const written = readFileSync(usageFileFor(dataDir, new Date("2026-09-03T00:00:00Z")), "utf8").trim();

    expect(usageRecordOf(dirty)).toEqual(JSON.parse(written));
    expect(usageRecordOf(dirty)).toMatchObject({ input: 0, output: 12, cachedInput: 0, costUsd: null });
  });
});

describe("usage ledger reads", () => {
  let dataDir: string;
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-usage-")); });
  afterEach(async () => { await removeTempDir(dataDir); });

  const september = { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") };
  const both = { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-10-31T23:59:59Z") };
  const file = () => usageFileFor(dataDir, new Date("2026-09-15T00:00:00Z"));
  const line = (botId: string, at = "2026-09-22T00:00:00.000Z") => JSON.stringify({ ...row({ botId }), at }) + "\n";
  const botsIn = async (range: { from: Date; to: Date }) => (await readUsage(dataDir, range)).map((r) => r.botId);
  const seed = async () => {
    appendUsage(dataDir, row({ at: "2026-09-03T10:00:00.000Z" }));
    appendUsage(dataDir, row({ at: "2026-09-20T11:00:00.000Z", botId: "b2", botName: "Clerk", costUsd: null }));
    appendUsage(dataDir, row({ at: "2026-10-01T00:00:00.000Z", botId: "b3", botName: "Later" }));
    await flushUsageLedger(dataDir);
  };

  it("keeps a month's rows, and answers every later read and range from them", async () => {
    await seed();
    const first = await readUsage(dataDir, both);
    expect(first.map((r) => r.botId)).toEqual(["b1", "b2", "b3"]);
    const again = await readUsage(dataDir, both);
    expect(again.every((r, index) => r === first[index])).toBe(true);
    const late = await readUsage(dataDir, { from: new Date("2026-09-10T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") });
    expect(late).toHaveLength(1);
    expect(late[0]).toBe(first[1]);
  });

  it("reads only what was added since, once, however many reads overlap", async () => {
    await seed();
    const [first] = await readUsage(dataDir, september);
    appendUsage(dataDir, row({ at: "2026-09-21T00:00:00.000Z", botId: "b4" }));
    await flushUsageLedger(dataDir);
    appendFileSync(file(), '{"half a line');
    const [one, other] = await Promise.all([readUsage(dataDir, september), readUsage(dataDir, september)]);
    expect(one.map((r) => r.botId)).toEqual(["b1", "b2", "b4"]);
    expect(other).toEqual(one);
    expect(one[0]).toBe(first);
    expect(other[0]).toBe(first);
    appendFileSync(file(), `", "x": 1}\n${line("b5")}`);
    expect(await botsIn(september)).toEqual(["b1", "b2", "b4", "b5"]);
    appendFileSync(file(), line("b6").trimEnd());
    expect(await botsIn(september)).toEqual(["b1", "b2", "b4", "b5", "b6"]);
    appendFileSync(file(), `\n${line("b7")}`);
    expect(await botsIn(september)).toEqual(["b1", "b2", "b4", "b5", "b6", "b7"]);
  });

  it("finds a row booked before it asks, however far someone else's read has come", async () => {
    await seed();
    for (let turns = 0; turns < 12; turns += 1) {
      const earlier = readUsage(dataDir, september);
      for (let turn = 0; turn < turns; turn += 1) await new Promise<void>((next) => setImmediate(next));
      appendFileSync(file(), line(`after-${turns}`));
      expect((await botsIn(september)).at(-1)).toBe(`after-${turns}`);
      await earlier;
    }
  });

  it("stops between two batches once its page has gone", async () => {
    await seed();
    appendFileSync(file(), line("busy").repeat(4_500));
    const page = new AbortController();
    let read = 0;
    await expect((async () => {
      for await (const batch of usageRows(dataDir, september, { gone: page.signal })) {
        read += batch.length;
        page.abort();
      }
    })()).rejects.toThrow();
    expect(read).toBe(1_000);
  });

  it("reads the whole file again when it changed in any other way", async () => {
    await seed();
    await readUsage(dataDir, september);
    const written = readFileSync(file(), "utf8");
    writeFileSync(file(), written.replace('"botId":"b1"', '"botId":"c1"'));
    // Windows steps a file's time by some 16 ms, so two quick writes of one size can carry the same one.
    utimesSync(file(), new Date(), new Date(Date.now() + 1_000));
    expect(await botsIn(september)).toEqual(["c1", "b2"]);
    writeFileSync(file(), written.replace('"botId":"b1"', '"botId":"longer-name"') + line("b5"));
    expect(await botsIn(september)).toEqual(["longer-name", "b2", "b5"]);
    writeFileSync(file(), line("d1"));
    expect(await botsIn(september)).toEqual(["d1"]);

    writeFileSync(`${file()}.next`, line("e1") + line("e2"));
    renameSync(`${file()}.next`, file());
    expect(await botsIn(september)).toEqual(["e1", "e2"]);
    rmSync(file());
    expect(await botsIn(september)).toEqual([]);
    expect(await botsIn(both)).toEqual(["b3"]);
  });

  it("never takes something that is no file for a month without use", async () => {
    mkdirSync(join(dataDir, "usage"));
    // Both can be opened and say they are empty: a folder on Windows, a device elsewhere.
    if (process.platform === "win32") mkdirSync(file()); else symlinkSync("/dev/null", file());
    await expect(readUsage(dataDir, september, { requireReadable: true })).rejects.toThrow("not a file");
    expect(await botsIn(september)).toEqual([]);
  });

  it("lets other work run while it reads a long ledger", async () => {
    await seed();
    appendFileSync(file(), line("busy").repeat(4_500));
    let others = 0, stopped = false;
    const work = () => { others += 1; if (!stopped) setImmediate(work); };
    setImmediate(work);
    for (const read of ["first", "again"]) {
      const sizes: number[] = [], otherWork: number[] = [];
      for await (const batch of usageRows(dataDir, september)) { sizes.push(batch.length); otherWork.push(others); }
      expect(sizes.reduce((sum, size) => sum + size, 0), read).toBe(4_502);
      expect(Math.max(...sizes), read).toBeLessThanOrEqual(1_000);
      expect(new Set(otherWork).size, `${read}: something else ran between every two batches`).toBe(sizes.length);
    }
    stopped = true;
  });

  it("hands every reader the same row objects, which no summary changes", async () => {
    await seed();
    const frozen = <T>(value: T): T => {
      if (value && typeof value === "object") { Object.freeze(value); Object.values(value).forEach(frozen); }
      return value;
    };
    const rows = frozen(await readUsage(dataDir, both));
    const before = JSON.stringify(rows);
    for (const groupBy of USAGE_GROUPINGS) summarizeUsage(rows, groupBy, null, groupBy === "model" ? null : "model");
    usageCsv(rows);
    summarizeInsights(rows, { from: "2026-09-01", to: "2026-10-31" }, "UTC");
    expect(JSON.stringify(await readUsage(dataDir, both))).toBe(before);
  });
});

describe("usage ranges", () => {
  const now = new Date("2026-09-15T12:00:00Z");

  it("defaults to the month to date and accepts inclusive day bounds", () => {
    expect(parseUsageRange(undefined, undefined, now)).toEqual({ from: new Date("2026-09-01T00:00:00Z"), to: now });
    const range = parseUsageRange("2026-08-01", "2026-08-31", now)!;
    expect(range.from.toISOString()).toBe("2026-08-01T00:00:00.000Z");
    expect(range.to.toISOString()).toBe("2026-08-31T23:59:59.999Z");
  });

  it("rejects malformed, impossible, reversed, or year-long ranges", () => {
    expect(parseUsageRange("2026-8-1", undefined, now)).toBeNull();
    expect(parseUsageRange("2026-02-31", undefined, now)).toBeNull();
    expect(parseUsageRange("2026-09-10", "2026-09-01", now)).toBeNull();
    expect(parseUsageRange("2025-01-01", "2026-09-01", now)).toBeNull();
    expect(parseUsageRange("2025-09-10", "2026-09-10", now)).not.toBeNull();
  });
});

describe("usage summaries", () => {
  const rows: UsageRow[] = [
    { ...row({ at: "2026-09-01T10:00:00.000Z" }), at: "2026-09-01T10:00:00.000Z" } as UsageRow,
    { ...row({ at: "2026-09-01T11:00:00.000Z", botId: "b2", botName: "Clerk", model: "gpt-5", driverKind: "codex", costUsd: null, trigger: { kind: "owner" } }), at: "2026-09-01T11:00:00.000Z" } as UsageRow,
    { ...row({ at: "2026-09-02T09:00:00.000Z", input: 100, output: 50, cachedInput: 0, costUsd: 0.5, trigger: { kind: "routine", routineId: "r1", label: "Morning digest" } }), at: "2026-09-02T09:00:00.000Z" } as UsageRow,
    { ...row({ at: "2026-09-02T10:00:00.000Z", botId: "b2", botName: "Clerk", costUsd: 0.001, trigger: { kind: "bot", botId: "b1" } }), at: "2026-09-02T10:00:00.000Z" } as UsageRow,
  ];

  it("groups by bot, money first, and counts unpriced rows instead of hiding them", () => {
    const summary = summarizeUsage(rows, "bot");
    expect(summary.groups.map((g) => [g.label, g.turns, g.costUsd, g.unpriced])).toEqual([
      ["Scout", 2, 0.512, 0],
      ["Clerk", 2, 0.001, 1],
    ]);
    expect(summary.total).toMatchObject({ turns: 4, input: 1200 + 1200 + 100 + 1200, output: 300 + 300 + 50 + 300, cachedInput: 900 * 3, unpriced: 1 });
    expect(summary.total.costUsd).toBeCloseTo(0.513, 6);
  });

  it("groups by person with stable keys, by model, by engine, and by day in date order", () => {
    expect(summarizeUsage(rows, "user").groups.map((g) => [g.key, g.label])).toEqual([
      ["routine:r1", "Routine: Morning digest"],
      ["user:ada@example.test", "ada@example.test"],
      ["bot", "Bot to bot"],
      ["owner", "This computer"],
    ]);
    expect(summarizeUsage(rows, "model").groups.map((g) => g.key)).toEqual(["model:claudeAgent/claude-sonnet-5", "model:codex/gpt-5"]);
    expect(summarizeUsage(rows, "engine").groups.map((g) => g.label)).toEqual(["claudeAgent", "codex"]);
    expect(summarizeUsage(rows, "day").groups.map((g) => [g.label, g.turns])).toEqual([["2026-09-01", 2], ["2026-09-02", 2]]);
    expect(summarizeUsage([], "day")).toEqual({ groups: [], total: expect.objectContaining({ turns: 0, costUsd: null }) });
  });

  it("splits any group by model, largest bar first, only when a different dimension is asked for", () => {
    const mixed: UsageRow[] = [
      rows[0]!,
      { ...rows[0]!, model: "gpt-6.1-sol", driverKind: "codex", instanceId: "codex", input: 100, output: 20, cachedInput: 0, costUsd: 0.001 },
      rows[1]!,
    ];
    const [scout, clerk] = summarizeUsage(mixed, "bot", null, "model").groups;
    expect(scout!.segments?.map((piece) => [piece.key, piece.input, piece.output])).toEqual([
      ["model:claudeAgent/claude-sonnet-5", 1200, 300],
      ["model:codex/gpt-6.1-sol", 100, 20],
    ]);
    expect(clerk!.segments?.map((piece) => piece.key)).toEqual(["model:codex/gpt-5"]);
    expect(summarizeUsage(mixed, "bot").groups[0]!.segments).toBeUndefined();
    expect(summarizeUsage(mixed, "model", null, "model").groups[0]!.segments).toBeUndefined();
    expect(summarizeUsage(mixed, "day", null, "model").groups[0]!.segments?.map((piece) => piece.key)).toEqual([
      "model:claudeAgent/claude-sonnet-5",
      "model:codex/gpt-5",
      "model:codex/gpt-6.1-sol",
    ]);
  });

  it("orders a group's segments by the fresh tokens its bar draws, not by cached input", () => {
    const cached: UsageRow = {
      ...rows[0]!,
      model: "claude-sonnet-5",
      input: 10_000,
      cachedInput: 9_800,
      output: 100,
    };
    const fresh: UsageRow = {
      ...rows[0]!,
      model: "gpt-6.1-sol",
      driverKind: "codex",
      instanceId: "codex",
      input: 600,
      output: 100,
      cachedInput: 0,
    };
    expect(summarizeUsage([cached, fresh], "bot", null, "model").groups[0]!.segments?.map((piece) => piece.key)).toEqual([
      "model:codex/gpt-6.1-sol",
      "model:claudeAgent/claude-sonnet-5",
    ]);
  });

  it("keeps the bar total additive when one row's cached input exceeds its input", () => {
    const uneven: UsageRow[] = [
      { ...row({ model: "claude-sonnet-5", input: 100, output: 10, cachedInput: 150 }), at: "2026-09-01T10:00:00.000Z" } as UsageRow,
      { ...row({ model: "gpt-6.1-sol", driverKind: "codex", instanceId: "codex", input: 500, output: 50, cachedInput: 100 }), at: "2026-09-01T11:00:00.000Z" } as UsageRow,
    ];
    const [scout] = summarizeUsage(uneven, "bot", null, "model").groups;
    const fresh = (entry: UsageRow) =>
      Math.max(0, entry.input - Math.min(entry.cachedInput ?? 0, entry.input)) + entry.output;
    const expected = uneven.reduce((sum, entry) => sum + fresh(entry), 0);
    expect(scout!.barTokens).toBe(expected);
    expect(scout!.segments!.reduce((sum, piece) => sum + (piece.barTokens ?? 0), 0)).toBe(expected);
    expect(scout!.barTokens).toBe(460);
    expect(scout!.input - Math.min(scout!.cachedInput, scout!.input) + scout!.output).toBe(410);
  });

  it("groups by routine, with every non-routine turn in one manual bucket", () => {
    const summary = summarizeUsage(rows, "routine");
    expect(summary.groups.map((g) => [g.key, g.label, g.turns, g.costUsd])).toEqual([
      ["routine:r1", "Morning digest", 1, 0.5],
      ["manual", "Not from a routine", 3, expect.closeTo(0.013, 6)],
    ]);
    expect(summary.total.turns).toBe(4);
  });

  it("prices groups from the operator's list and adds a billable column to the CSV only then", () => {
    const prices = { default: { inputPerMillion: 1000, outputPerMillion: 2000 }, "codex/gpt-5": { inputPerMillion: 0, outputPerMillion: 0 } };
    const priced = summarizeUsage(rows, "bot", prices);
    // Scout: one claude turn of 1200 in (900 cached at the input rate) / 300 out, one of 100 / 50
    expect(priced.groups[0]!.billableUsd).toBeCloseTo((1200 * 1000 + 300 * 2000) / 1e6 + (100 * 1000 + 50 * 2000) / 1e6, 9);
    // Clerk: one gpt-5 turn priced at zero, one claude turn at the default
    expect(priced.groups[1]!.billableUsd).toBeCloseTo((1200 * 1000 + 300 * 2000) / 1e6, 9);
    expect(priced.total.billableUsd).toBeCloseTo(priced.groups[0]!.billableUsd! + priced.groups[1]!.billableUsd!, 9);
    expect(summarizeUsage(rows, "bot").total.billableUsd).toBeNull();
    expect(usageCsv([rows[0]!], prices).split("\n")[0]).toContain(",cost_usd,cost_source,billable_usd,thread");
    expect(usageCsv([rows[0]!], prices).split("\n")[1]).toContain(",0.012,reported,1.8,t1");
    const lastColumns = (csv: string) => csv.trim().split("\n").map((line) => line.split(",").at(-1));
    expect(lastColumns(usageCsv([rows[0]!], prices, "INR"))).toEqual(["billable_currency", "INR"]);
    expect(usageCsv([rows[0]!]).split("\n")[0]).not.toContain("billable_");
  });

  it("groups by department as booked, and counts a routine's or a teammate's work for a person as theirs", () => {
    const booked: UsageRow[] = [
      { ...rows[0]!, section: "Finance" },
      { ...rows[2]!, section: "Finance", trigger: { kind: "routine", routineId: "r1", label: "Morning digest", email: "ada@example.test" } },
      { ...rows[3]!, trigger: { kind: "bot", botId: "b1", email: "bob@example.test" } },
      rows[1]!,
    ];
    expect(summarizeUsage(booked, "department").groups.map((g) => [g.key, g.label, g.turns])).toEqual([
      ["department:Finance", "Finance", 2],
      ["department:", "", 2],
    ]);
    expect(summarizeUsage(booked, "user").groups.map((g) => [g.key, g.turns])).toEqual([
      ["user:ada@example.test", 2],
      ["user:bob@example.test", 1],
      ["owner", 1],
    ]);
    expect(summarizeUsage(booked, "routine").groups[0]).toMatchObject({ key: "routine:r1", turns: 1 });
    expect(usageCsv([booked[1]!]).split("\n")[1]).toMatch(/,Finance,ada@example\.test,$/);
  });

  it("groups by customer as booked, says what each amount leaves out, and keeps older and other work apart from every customer", () => {
    const booked: UsageRow[] = [
      { ...rows[0]!, tenant: "north", billing: "metered", costUsd: 0.5, costSource: "estimated" },
      { ...rows[1]!, tenant: "north", billing: "metered", costUsd: null },
      { ...rows[2]!, tenant: "north", billing: "subscription", costUsd: 0.25 },
      { ...rows[0]!, tenant: "-south", billing: "local", costUsd: 0.125, costSource: "estimated" },
      rows[3]!,
    ];
    const prices = { "gpt-5": { inputPerMillion: 1000, outputPerMillion: 0 } };
    const summary = summarizeUsage(booked, "customer", prices, null, () => false);
    expect(summary.groups.map((g) => [g.key, g.label, g.turns, g.costUsd, g.estimatedUsd, g.notBilledUsd, g.unpriced, g.unbillable])).toEqual([
      ["customer:north", "north", 3, 0.75, 0.5, 0.25, 1, 2],
      ["customer:-south", "-south", 1, 0.125, 0.125, 0.125, 0, 1],
      ["customer:", "", 1, rows[3]!.costUsd, null, undefined, 0, 1],
    ]);
    expect(summary.groups[0]!.billableUsd).toBeCloseTo(1200 * 1000 / 1e6, 9);
    expect(summary.groups[1]!.billableUsd).toBeNull();
    expect(usageCsv(booked).trim().split("\n").map((line) => line.split(",").at(-1))).toEqual(["customer", "north", "north", "north", "'-south", ""]);
  });

  it("never charges a turn whose AI didn't say what it used as free, and counts a turn split by model once", () => {
    const silent: UsageRow = { ...rows[0]!, tenant: "north", input: 0, output: 0, cachedInput: 0, costUsd: null };
    const booked: UsageRow[] = [
      { ...silent, turnId: "stopped" },
      { ...silent, turnId: "stopped", model: "another-model" },
      { ...silent, turnId: "cost-only", costUsd: 0.05 },
      { ...silent, turnId: "used-nothing", costUsd: 0 },
      { ...rows[0]!, tenant: "north", turnId: "ordinary" },
    ];
    const prices = { default: { inputPerMillion: 1000, outputPerMillion: 0 } };
    const { groups: [north], total } = summarizeUsage(booked, "customer", prices);
    expect(north).toMatchObject({ turns: 4, unpriced: 1, unbillable: 2, billableUsd: expect.closeTo(1200 * 1000 / 1e6, 9) });
    expect(total).toMatchObject({ turns: 4, unpriced: 1, unbillable: 2 });
    const [header, ...lines] = usageCsv(booked, prices).trim().split("\n").map((line) => line.split(","));
    expect(lines.map((cells) => cells[header!.indexOf("billable_usd")])).toEqual(["", "", "", "0", "1.2"]);
  });

  it("names a person by email before device label and never throws on an empty trigger", () => {
    expect(triggerLabel({ kind: "user", label: "Phone" })).toBe("Phone");
    expect(triggerKey({ kind: "user", email: "Ada@Example.test" })).toBe("user:ada@example.test");
    expect(triggerKey({ kind: "user" })).toBe("user:unknown");
    expect(triggerLabel({ kind: "routine" })).toBe("Routine: unknown");
  });

  it("keeps helper-model calls in a group of their own, apart from bot-to-bot turns, and never as a routine", () => {
    const helper: UsageRow = {
      ...row({ botId: "b2", botName: "Clerk", threadId: "memory-1", instanceId: "claude", driverKind: "claudeAgent", model: "claude-haiku-4-5", costUsd: 0.002, trigger: { kind: "helper", botId: "b2", job: "memory" } }),
      at: "2026-09-02T11:00:00.000Z",
    };
    expect(triggerKey(helper.trigger)).toBe("helper");
    expect(triggerLabel(helper.trigger)).toBe("Helper model");
    const byPerson = summarizeUsage([...rows, helper], "user").groups;
    expect(byPerson.find((group) => group.key === "helper")).toMatchObject({ label: "Helper model", turns: 1, costUsd: 0.002 });
    expect(byPerson.find((group) => group.key === "bot")).toMatchObject({ label: "Bot to bot", turns: 1, costUsd: 0.001 });
    // still the bot's spend, on the helper's engine, and not a routine's
    expect(summarizeUsage([helper], "bot").groups.map((group) => group.label)).toEqual(["Clerk"]);
    expect(summarizeUsage([helper], "engine").groups.map((group) => group.label)).toEqual(["claudeAgent"]);
    expect(summarizeUsage([helper], "routine").groups.map((group) => group.key)).toEqual(["manual"]);
    expect(usageCsv([helper]).split("\n")[1]).toBe("2026-09-02T11:00:00.000Z,Clerk,claude-haiku-4-5,claudeAgent,Helper model,1200,300,900,0.002,reported,memory-1,,,");
  });

  it("exports spreadsheet-safe CSV with one line per turn", () => {
    const csv = usageCsv([
      rows[0]!,
      { ...rows[1]!, botName: '=HYPERLINK("x")', trigger: { kind: "user", email: "a,b@example.test" } },
    ]);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("time,bot,model,engine,triggered_by,input_tokens,output_tokens,cached_input_tokens,cost_usd,cost_source,thread,department,person,customer");
    expect(lines[1]).toBe("2026-09-01T10:00:00.000Z,Scout,claude-sonnet-5,claudeAgent,ada@example.test,1200,300,900,0.012,reported,t1,,ada@example.test,");
    expect(lines[2]).toContain("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(lines[2]).toContain('"a,b@example.test"');
    expect(lines[2]).toMatch(/,,,t1,,"a,b@example.test",$/);
    expect(usageCsv([{ ...rows[0]!, costSource: "estimated" }]).split("\n")[1]).toContain(",0.012,estimated,t1");
  });

  it("keeps estimates apart from reported cost, and reads rows written before estimates existed as reported", () => {
    const estimated = { ...rows[1]!, costUsd: 0.2, costSource: "estimated" as const };
    const legacy = { ...rows[0]! }; // costUsd 0.012, no costSource
    const summary = summarizeUsage([legacy, estimated, rows[2]!], "bot");
    expect(summary.total.costUsd).toBeCloseTo(0.712, 9);
    expect(summary.total.estimatedUsd).toBeCloseTo(0.2, 9);
    expect(summary.total.unpriced).toBe(0);
    const clerk = summary.groups.find((g) => g.label === "Clerk")!;
    expect(clerk).toMatchObject({ costUsd: 0.2, estimatedUsd: 0.2 });
    expect(summary.groups.find((g) => g.label === "Scout")!.estimatedUsd).toBeNull();
    expect(summarizeUsage([rows[1]!], "bot").total).toMatchObject({ costUsd: null, estimatedUsd: null, unpriced: 1 });
  });

  it("deduplicates turns by threadId and turnId within total, groups, and segments while keeping row counts without turnId", () => {
    const split = [
      { ...row({ botId: "b1", botName: "Scout", threadId: "t1", instanceId: "claude", driverKind: "claudeAgent", model: "claude-sonnet-5-5", costUsd: 0.01 }), at: "2026-09-01T10:00:00.000Z", turnId: "turn-1", input: 12, cachedInput: 2, output: 5 },
      { ...row({ botId: "b1", botName: "Scout", threadId: "t1", instanceId: "claude", driverKind: "claudeAgent", model: "claude-haiku-5-5", costUsd: 0.02 }), at: "2026-09-01T10:00:00.000Z", turnId: "turn-1", input: 120, cachedInput: 20, output: 20 },
      { ...row({ botId: "b1", botName: "Scout", threadId: "t1", instanceId: "claude", driverKind: "claudeAgent", model: "claude-sonnet-5-5", costUsd: 0.03 }), at: "2026-09-01T11:00:00.000Z" },
    ];
    const byBot = summarizeUsage(split, "bot", null, "model");
    expect(byBot.total).toMatchObject({ turns: 2, input: 1332, output: 325, cachedInput: 922 });
    expect(byBot.total.costUsd).toBeCloseTo(0.06, 12);
    expect(byBot.groups[0]).toMatchObject({ key: "bot:b1", turns: 2 });
    expect(byBot.groups[0]!.segments?.find((segment) => segment.label === "claude-sonnet-5-5")).toMatchObject({ turns: 2 });
    expect(byBot.groups[0]!.segments?.find((segment) => segment.label === "claude-haiku-5-5")).toMatchObject({ turns: 1 });
    const byModel = summarizeUsage(split, "model");
    expect(byModel.total.turns).toBe(2);
    expect(byModel.groups.map((group) => [group.label, group.turns])).toEqual([["claude-sonnet-5-5", 2], ["claude-haiku-5-5", 1]]);
  });
});
