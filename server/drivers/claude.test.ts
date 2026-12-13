import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR, ensureDirs, instanceConfigs, type AppConfig } from "../config.ts";
import { type ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { claudeHookSettings } from "./claude-hooks.ts";
import { turnModelShares } from "./claude-cost-history.ts";
import { ClaudeDriver, hookTokenFile, claudeCostSnapshot, restoredCostBase, turnCostFromRunningTotal } from "./claude.ts";
import { spawnContractDiff } from "./claude-spawn-contract.ts";
import { sumNativeTurnResults } from "./claude-turn-result.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { rebuiltSessionNotice } from "../resume-recovery.ts";
import { ephemeralWorkspaceTokenPath } from "../workspace-backup-policy.ts";
import { FAKE_CLI } from "../testing/claude-driver-turns.ts";

// The turn tests on the fake CLI are in claude-turns.test.ts and its numbered siblings.
describe("ClaudeDriver.decodeConfig", () => {
  it("quotes hook paths as shell data rather than JSON strings", () => {
    const settings = claudeHookSettings("/tmp/it's $OMB_HOOK_TEST `literal`/helper.ts", "linux") as { PostToolUse: Array<{ hooks: Array<{ command: string }> }> };
    expect(settings.PostToolUse[0]!.hooks[0]!.command).toContain("'/tmp/it'\\''s $OMB_HOOK_TEST `literal`/helper.ts'");
  });

  it("starts the hook helper without a shell on Windows, where Git Bash or PowerShell would read the command line", () => {
    const helper = "C:\\Users\\it's $OMB_HOOK_TEST `literal`\\helper.ts";
    const settings = claudeHookSettings(helper, "win32") as { PostToolUseFailure: Array<{ hooks: unknown[] }> };
    expect(settings.PostToolUseFailure[0]!.hooks).toEqual([{ type: "command", command: process.execPath, args: [helper], timeout: 5 }]);
  });

  it("hooks failed tool calls too, so a timed-out command can be given a hint", () => {
    expect(Object.keys(claudeHookSettings("/tmp/helper.ts"))).toContain("PostToolUseFailure");
  });

  it("starts a hook process that holds the engine only where the harness replies: a failed shell call and a compaction", () => {
    type Entry = { matcher: string; hooks: Array<{ async?: boolean; timeout: number }> };
    const settings = claudeHookSettings("/tmp/helper.ts", "linux") as Record<string, Entry[]>;
    const held = Object.entries(settings).map(([event, [entry]]) => [event, entry!.matcher, entry!.hooks[0]!.async ?? false]);
    expect(held).toEqual([
      ["PostToolUse", "", true],
      ["PostToolUseFailure", "Bash", false],
      ["PreCompact", "", false],
      ["SessionStart", "compact", false],
    ]);
    expect(settings.PostToolUse![0]!.hooks[0]!.timeout).toBeGreaterThan(30);
  });

  it("keeps the per-turn hook token where workspace backups never look", () => {
    const path = relative(DATA_DIR, hookTokenFile("thread", "bot")).replaceAll("\\", "/");
    expect(ephemeralWorkspaceTokenPath(path)).toBe(true);
    expect(ephemeralWorkspaceTokenPath(path.split("/")[0]!)).toBe(true);
  });

  it("defaults to the claude binary with acceptEdits", () => {
    expect(ClaudeDriver.decodeConfig({})).toEqual({ cli: "claude", permissionMode: "acceptEdits" });
    expect(ClaudeDriver.decodeConfig(undefined)).toEqual({ cli: "claude", permissionMode: "acceptEdits" });
  });

  it("bills a steered continuation's native results as one turn", () => {
    const first = { ok: true, stopReason: "end_turn", cost: 0.01, usage: { input: 12, output: 5, cachedInput: 2 } };
    expect(sumNativeTurnResults(null, first)).toEqual(first);
    expect(sumNativeTurnResults(first, { ok: true, stopReason: "end_turn", cost: 0.03, usage: { input: 3, output: 4 } }))
      .toEqual({ ok: true, stopReason: "end_turn", cost: 0.03, usage: { input: 15, output: 9, cachedInput: 2 } });
    expect(sumNativeTurnResults(first, { ok: false, stopReason: null, cost: null }))
      .toEqual({ ok: false, stopReason: "end_turn", cost: 0.01, usage: first.usage });
    expect(sumNativeTurnResults({ ok: true, stopReason: null, cost: null }, { ok: true, stopReason: null, cost: null }))
      .toEqual({ ok: true, stopReason: null, cost: null });
  });

  it("accepts the three known permission modes", () => {
    for (const permissionMode of ["acceptEdits", "auto", "bypassPermissions"] as const) {
      expect(ClaudeDriver.decodeConfig({ permissionMode }).permissionMode).toBe(permissionMode);
    }
  });

  it("books a turn's share of the CLI's running cost total", () => {
    expect(turnCostFromRunningTotal(1.5822674, null)).toBe(1.5822674);
    expect(turnCostFromRunningTotal(1.7255570000000002, 1.5822674)).toBe(0.1432896);
    expect(turnCostFromRunningTotal(0.03, 0.02)).toBe(0.01);
    expect(turnCostFromRunningTotal(0.02, 0.02)).toBe(0);
    expect(turnCostFromRunningTotal(null, 0.02)).toBeNull();
    expect(turnCostFromRunningTotal(0.004, 0.02)).toBe(0.004);
  });

  it("finds the running cost the CLI restored for a resumed session", () => {
    // Real 2.1.282 frames: modelUsage is [input, cache read, cache write, output] per model for the session.
    const opus = (total: number, tokens: [number, number, number, number]) => claudeCostSnapshot(total, {
      "claude-opus-5-5": { inputTokens: tokens[0], cacheReadInputTokens: tokens[1], cacheCreationInputTokens: tokens[2], outputTokens: tokens[3], costUSD: total },
    })!;
    const earlier = [
      opus(1.5822674, [18, 776097, 103347, 30010]),
      opus(1.7255570000000002, [24, 1167845, 107739, 31499]),
      opus(3.2557024000000006, [34, 1682172, 227804, 54835]),
      opus(4.3538464, [36, 1682172, 353781, 59351]),
    ];
    const resumed = opus(4.212299000000001, [60, 3542515, 254587, 73343]);
    expect(restoredCostBase(earlier, resumed, { input: 26, cacheRead: 1860343, cacheWrite: 26783, output: 18508 })).toBe(3.2557024000000006);
    const fresh = claudeCostSnapshot(0.20990999999999999, {
      "claude-haiku-4-5-20251001": { inputTokens: 978, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 10, costUSD: 0.001028 },
      "claude-sonnet-5": { inputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 52057, outputTokens: 65, costUSD: 0.208882 },
    })!;
    expect(restoredCostBase([], fresh, { input: 2, cacheRead: 0, cacheWrite: 52057, output: 65 })).toBe(0);
    const beforeInterrupt = opus(0.8265352, [20, 559016, 79339, 3997]);
    const afterInterrupt = opus(3.0735268, [86, 4211334, 254837, 9611]);
    expect(restoredCostBase([beforeInterrupt], afterInterrupt, { input: 48, cacheRead: 2873716, cacheWrite: 142479, output: 3805 })).toBe(0.8265352);
    expect(restoredCostBase([], resumed, { input: 26, cacheRead: 1860343, cacheWrite: 26783, output: 18508 })).toBe(0);
    expect(claudeCostSnapshot(null, {})).toBeNull();
  });

  it("splits a turn that ran two models into each model's own tokens and cost", () => {
    const state = (total: number, models: Record<string, { tokens: [number, number, number, number]; cost: number }>) => claudeCostSnapshot(total, Object.fromEntries(
      Object.entries(models).map(([model, one]) => [model, {
        inputTokens: one.tokens[0], cacheReadInputTokens: one.tokens[1], cacheCreationInputTokens: one.tokens[2], outputTokens: one.tokens[3], costUSD: one.cost,
      }]),
    ))!;
    const before = state(0.01, { sonnet: { tokens: [10, 2, 0, 5], cost: 0.01 } });
    const after = state(0.04, { sonnet: { tokens: [20, 4, 0, 10], cost: 0.02 }, haiku: { tokens: [100, 20, 0, 20], cost: 0.02 } });
    const usage = { input: 132, output: 25, cachedInput: 22 };
    expect(turnModelShares(before, after, usage, 0.03)).toEqual({
      sonnet: { input: 12, output: 5, cachedInput: 2, costUsd: 0.01 },
      haiku: { input: 120, output: 20, cachedInput: 20, costUsd: 0.02 },
    });
    // The turn's cost is shared out by the models' own cost, so the rows always add up to it.
    const shares = turnModelShares(before, after, usage, 0.06)!;
    expect(Object.values(shares).reduce((sum, share) => sum + share.costUsd!, 0)).toBeCloseTo(0.06, 10);
    expect(shares.haiku!.costUsd).toBe(0.04);
    // One model, growth that does not add up to the turn's usage, or a baseline the counts fell below: one row.
    expect(turnModelShares(null, state(0.01, { sonnet: { tokens: [10, 2, 0, 5], cost: 0.01 } }), { input: 12, output: 5, cachedInput: 2 }, 0.01)).toBeNull();
    expect(turnModelShares(before, after, { ...usage, input: 133 }, 0.03)).toBeNull();
    expect(turnModelShares(after, before, { input: 12, output: 5, cachedInput: 2 }, 0.03)).toBeNull();
    expect(turnModelShares(before, after, undefined, 0.03)).toBeNull();
  });

  it("matches a resumed turn split over two models by the sum of its growth", () => {
    const state = (total: number, models: Record<string, number>) => claudeCostSnapshot(total, Object.fromEntries(
      Object.entries(models).map(([model, input]) => [model, { inputTokens: input, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, costUSD: 0 }]),
    ))!;
    const earlier = [state(0.01, { A: 2 }), state(0.02, { A: 3 })];
    expect(restoredCostBase(earlier, state(0.03, { A: 3, B: 1 }), { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(0.01);
  });

  it("measures from the latest known state, not the highest total", () => {
    const state = (total: number, input: number) => claudeCostSnapshot(total, {
      A: { inputTokens: input, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, costUSD: total },
    })!;
    const earlier = [state(0.05, 5), state(0.03, 4)];
    expect(restoredCostBase(earlier, state(0.06, 8), { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(0.03);
  });

  it("throws on an invalid permissionMode (registry downgrades this to a shadow)", () => {
    expect(() => ClaudeDriver.decodeConfig({ permissionMode: "yolo" })).toThrow(/permissionMode/);
  });

  it("normalizes and deduplicates built-in tool lists", () => {
    expect(
      ClaudeDriver.decodeConfig({
        tools: [" Read ", "WebFetch", "Read"],
        disallowedTools: [" Bash(git *) ", "Bash(git *)"],
      }),
    ).toMatchObject({
      tools: ["Read", "WebFetch"],
      disallowedTools: ["Bash(git *)"],
    });
    expect(ClaudeDriver.decodeConfig({ tools: [] }).tools).toEqual([]);
  });

  it.each([
    ["tools", "Read"],
    ["tools", ["Read", " "]],
    ["disallowedTools", [42]],
  ])("rejects invalid %s configuration", (field, value) => {
    expect(() => ClaudeDriver.decodeConfig({ [field]: value })).toThrow(new RegExp(field));
  });

  it("advertises per-bot local CUA but rejects legacy bypass turns without a mode", async () => {
    const bypass = await ClaudeDriver.create({
      instanceId: "claude-bypass",
      displayName: "Claude Bypass",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" },
    });
    expect(bypass.adapter.capabilities.localComputerMcp).toBe(true);
    await expect(
      bypass.adapter.sendTurn({
        threadId: "t-bypass-local",
        text: "click",
        integrations: {
          localComputer: {
            command: "/cua-driver",
            args: ["mcp"],
            env: {},
            platform: "linux",
            scope: "local-computer",
          },
        },
      }),
    ).rejects.toThrow(/interactive approval broker/);
    expect(bypass.startAuthentication).toBeTypeOf("function");
    expect(bypass.signOut).toBeTypeOf("function");
    await bypass.dispose();
  });

  it("disposes its account controller while a logout is running", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-logout-dispose-"));
    const cli = join(home, "fake-logout.mjs");
    const pidPath = join(home, "logout-pid");
    writeFileSync(cli, [
      "#!/usr/bin/env node",
      'import { renameSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'if (process.argv.slice(2).join(" ") !== "auth logout") process.exit(2);',
      'const marker = join(process.env.HOME, "logout-pid");',
      'writeFileSync(marker + ".tmp", String(process.pid));',
      'renameSync(marker + ".tmp", marker);',
      'setInterval(() => {}, 1000);',
    ].join("\n"), { mode: 0o700 });
    const instance = await ClaudeDriver.create({
      instanceId: "claude-logout-dispose", displayName: "Fixture", enabled: true,
      config: { cli, permissionMode: "acceptEdits" },
      environment: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
    });
    const pending = instance.signOut!().catch(() => {});
    let pid: number | undefined;
    const alive = (value: number) => { try { process.kill(value, 0); return true; } catch { return false; } };
    try {
      await expect.poll(() => existsSync(pidPath), { timeout: 10_000 }).toBe(true);
      pid = Number(readFileSync(pidPath, "utf8"));
      await instance.dispose();
      expect(alive(pid)).toBe(false);
      await expect(instance.signOut!()).rejects.toThrow("provider was removed");
    } finally {
      if (pid !== undefined && alive(pid)) {
        if (process.platform === "win32") process.kill(pid, "SIGKILL");
        else process.kill(-pid, "SIGKILL");
      }
      await instance.dispose();
      await pending;
      await removeTempDir(home);
    }
  }, 60_000);

});

describe("spawnContractDiff", () => {
  const key = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    args: ["--model", "opus"],
    system: "stable",
    mcpServers: { agents: { command: "node", args: ["agents"], env: { TOKEN: "secret" } } },
    cwd: "/work",
    model: "opus",
    base: null,
    configDir: null,
    hooks: false,
    toolSearch: false,
    botSettings: "aaa",
    auth: "bbb",
    ...overrides,
  });

  it("reports nothing for identical keys", () => {
    expect(spawnContractDiff(key(), key())).toEqual([]);
  });

  it("names changed scalar fields", () => {
    expect(spawnContractDiff(key(), key({ model: "sonnet" }))).toEqual(["model"]);
  });

  it("names added and removed MCP servers without their configs", () => {
    expect(spawnContractDiff(key(), key({ mcpServers: {} }))).toEqual(["mcpServers:-agents"]);
    expect(spawnContractDiff(key({ mcpServers: {} }), key())).toEqual(["mcpServers:+agents"]);
  });

  it("names a server whose config changed, not the config", () => {
    const changed = spawnContractDiff(key(), key({ mcpServers: { agents: { command: "node", args: ["agents"], env: { TOKEN: "rotated" } } } }));
    expect(changed).toEqual(["mcpServers:~agents"]);
    expect(JSON.stringify(changed)).not.toContain("rotated");
  });

  it("reports nothing for unparseable keys", () => {
    expect(spawnContractDiff("not json", key())).toEqual([]);
    expect(spawnContractDiff(key(), "{")).toEqual([]);
  });

  it("names a server called constructor, which Object.prototype also has", () => {
    const withConstructor = { constructor: { command: "node", args: ["ctor"] } };
    expect(spawnContractDiff(key({ mcpServers: {} }), key({ mcpServers: withConstructor }))).toEqual(["mcpServers:+constructor"]);
    expect(spawnContractDiff(key({ mcpServers: withConstructor }), key({ mcpServers: {} }))).toEqual(["mcpServers:-constructor"]);
  });
});

describe("ClaudeDriver resume recovery (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const REBUILD = "[rebuild]\n\nUser: my dog is Biscuit\n\nwhat now?";

  beforeEach(async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-claude-recover-"));
    process.env.FAKE_CLAUDE_MODE = "dead-session";
    instance = await ClaudeDriver.create({
      instanceId: "claude-test",
      displayName: "Claude Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "auto" } as never,
    });
    recorder = recordEvents(instance.adapter);
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_DUMP;
    delete process.env.FAKE_CLAUDE_PROMPTS;
    delete process.env.FAKE_CLAUDE_TEXT_HANG;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });
  const launches = (file: string) => readFileSync(file, "utf8").trim().split("\n").length;
  const promptText = (prompt: any) => {
    const content = prompt.message.content;
    return typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("");
  };

  it("starts a fresh session carrying the rebuild when --resume is refused", async () => {
    const dump = join(scratch, "recovered.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const dispatch = await instance.adapter.sendTurn({
      threadId: "t-dead",
      text: "what now?",
      resumeCursor: "a-session-claude-no-longer-has",
      recoveryText: REBUILD,
    });
    await recorder.until((e) => e.type === "turn.completed");

    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: true, turnId: dispatch.turnId });
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    const started = recorder.events.filter((e) => e.type === "session.started");
    expect(started.length).toBeGreaterThan(0);
    expect(started.at(-1)).not.toMatchObject({ sessionId: "a-session-claude-no-longer-has" });
    expect(started.at(-1)).toMatchObject({ rebuilt: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--resume");
    const content = seen.prompt.message.content;
    const text = typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("");
    expect(text).toBe(REBUILD);
  });

  it("logs why the saved session could not be resumed before starting a new one", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await instance.adapter.sendTurn({ threadId: "t-logged", text: "what now?", resumeCursor: "an-outside-session", recoveryText: REBUILD });
      await recorder.until((e) => e.type === "turn.completed");
      const lines = logged.mock.calls.map((call) => String(call[0]));
      expect(lines.find((line) => line.includes("could not resume session an-outside-session"))).toMatch(/^claude \(claude-test\): could not resume session an-outside-session for thread t-logged, starting a new one: claude exited \d+ before result/u);
    } finally {
      logged.mockRestore();
    }
  });

  it("logs the CLI's own reason when it refuses --resume with an error result", async () => {
    process.env.FAKE_CLAUDE_MODE = "stale-session";
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await instance.adapter.sendTurn({ threadId: "t-logged-stale", text: "what now?", resumeCursor: "an-outside-session", recoveryText: REBUILD });
      await recorder.until((e) => e.type === "turn.completed");
      const lines = logged.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain("claude (claude-test): could not resume session an-outside-session for thread t-logged-stale, starting a new one: No conversation found with session ID: an-outside-session");
    } finally {
      logged.mockRestore();
    }
  });

  it("does not announce a replacement as rebuilt when there was nothing to replay", async () => {
    const dump = join(scratch, "no-replay.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-no-replay",
      text: "what now?",
      resumeCursor: "a-session-claude-no-longer-has",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const started = recorder.events.filter((e) => e.type === "session.started");
    expect(started.length).toBeGreaterThan(0);
    expect(started.at(-1)).not.toMatchObject({ rebuilt: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--resume");
    const content = seen.prompt.message.content;
    expect(typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("")).toBe("what now?");
  });

  it("recovers only once, then fails visibly", async () => {
    // exit-early refuses every launch, resumed or fresh.
    process.env.FAKE_CLAUDE_MODE = "exit-early";
    const prompts = join(scratch, "prompts.jsonl");
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    await instance.adapter.sendTurn({ threadId: "t-always-dead", text: "what now?", resumeCursor: "gone", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: false });
    expect(launches(prompts)).toBe(2);
  });

  it("rebuilds a session the CLI answers with \"No conversation found\" instead of exiting", async () => {
    process.env.FAKE_CLAUDE_MODE = "stale-session";
    const dump = join(scratch, "stale.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const prompts = join(scratch, "stale-prompts.jsonl");
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    const dispatch = await instance.adapter.sendTurn({
      threadId: "t-stale", text: "what now?", resumeCursor: "9de14760-idle-since-september", recoveryText: REBUILD,
    });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toEqual([expect.objectContaining({ ok: true, turnId: dispatch.turnId })]);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "session.started")).toEqual([
      expect.objectContaining({ rebuilt: true, sessionId: expect.not.stringMatching(/idle-since-september/) }),
    ]);
    const notices = () => recorder.events.filter((e) => e.type === "runtime.notice");
    expect(notices()).toEqual([expect.objectContaining({ message: rebuiltSessionNotice("Claude Code") })]);
    expect(launches(prompts)).toBe(2);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--resume");
    expect(promptText(seen.prompt)).toBe(REBUILD);
    const rebuilt = recorder.events.find((e) => e.type === "session.started") as { sessionId: string };
    await instance.adapter.sendTurn({ threadId: "t-stale", text: "and then?", resumeCursor: rebuilt.sessionId, recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId !== dispatch.turnId);
    expect(recorder.events.filter((e) => e.type === "session.started")).toEqual([
      expect.objectContaining({ rebuilt: true }),
      expect.not.objectContaining({ rebuilt: true }),
    ]);
    expect(notices()).toHaveLength(1);
  });

  it("says what failed when the fresh session ends in an error result too, after one rebuild", async () => {
    process.env.FAKE_CLAUDE_MODE = "error-result";
    const prompts = join(scratch, "error-prompts.jsonl");
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    await instance.adapter.sendTurn({ threadId: "t-error-result", text: "what now?", resumeCursor: "gone", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(launches(prompts)).toBe(2);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/^No conversation found with session ID: /) }),
    ]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toEqual([
      expect.objectContaining({ ok: false, stopReason: "error_during_execution" }),
    ]);
  });

  it("never resends a turn the CLI accepted before dying", async () => {
    process.env.FAKE_CLAUDE_MODE = "resume-dies-after-init";
    const prompts = join(scratch, "accepted-prompts.jsonl");
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    await instance.adapter.sendTurn({ threadId: "t-accepted", text: "what now?", resumeCursor: "accepted-then-died", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: false });
    expect(launches(prompts)).toBe(1);
  });

  it("never treats a crash on a fresh launch as a refused resume", async () => {
    process.env.FAKE_CLAUDE_MODE = "exit-early";
    const prompts = join(scratch, "fresh-crash-prompts.jsonl");
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    await instance.adapter.sendTurn({ threadId: "t-fresh-crash", text: "what now?", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: false });
    expect(launches(prompts)).toBe(1);
  });

  it("does not rebuild when there was no session to resume", async () => {
    process.env.FAKE_CLAUDE_MODE = "happy";
    const dump = join(scratch, "fresh.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-fresh", text: "what now?", recoveryText: REBUILD });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    const content = JSON.parse(readFileSync(dump, "utf8")).prompt.message.content;
    const text = typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("");
    expect(text).toBe("what now?");
  });
});

describe("ClaudeDriver snapshot auth (fake CLI)", () => {
  let instance: ProviderInstance;

  const create = async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-auth-test",
      displayName: "Claude Auth Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_AUTH;
    delete process.env.ANTHROPIC_API_KEY;
    await instance?.dispose();
  });

  it("reports authenticated when `auth status` says loggedIn", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
  });

  it("reports signed out when `auth status` says loggedIn:false", async () => {
    process.env.FAKE_CLAUDE_AUTH = "out";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  });

  it("leaves an unreadable `auth status` unconfirmed instead of trusting stale credential storage", async () => {
    await create();

    process.env.FAKE_CLAUDE_AUTH = "unsupported";
    const unsupported = await instance.snapshot();
    expect(unsupported.state).toBe("available");
    expect(unsupported.authenticated).toBeUndefined();

    process.env.FAKE_CLAUDE_AUTH = "malformed";
    expect((await instance.snapshot()).authenticated).toBeUndefined();

    // The turn strips inherited API keys, so the auth probe must too.
    process.env.FAKE_CLAUDE_AUTH = "inherited-api-key";
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  });

  describe("reads the person's own `claude` sign-in by itself, with no sign-in step in the app", () => {
    let home: string;
    const signInFile = () => join(home, ".claude", "fake-auth.json");
    const signInInTerminal = (email: string) => {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(signInFile(), JSON.stringify({ email }));
    };
    const createIn = async () => {
      instance = await ClaudeDriver.create({
        instanceId: "claude-auth-detect",
        displayName: "Claude Auth Detect",
        environment: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
        enabled: true,
        config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
      });
    };

    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "omb-claude-detect-"));
      process.env.FAKE_CLAUDE_AUTH = "file";
    });
    afterEach(async () => {
      delete process.env.FAKE_CLAUDE_SIGNED_OUT_FILE;
      await removeTempDir(home);
    });

    it("shows an account already signed in on this computer as ready, from the CLI's initialize answer", async () => {
      const probes = join(home, "probes.log");
      process.env.FAKE_CLAUDE_PROBE_LOG = probes;
      try {
        signInInTerminal("alice@example.com");
        await createIn();
        expect(await instance.snapshot()).toMatchObject({
          state: "available", authenticated: true, billing: "subscription",
          account: { email: "alice@example.com", plan: "pro" },
        });
        expect(readFileSync(probes, "utf8")).toMatch(/^init \d+$/m);
      } finally {
        delete process.env.FAKE_CLAUDE_PROBE_LOG;
      }
    });

    it("notices a sign-in finished in the terminal on its next read, with no restart", async () => {
      await createIn();
      expect(await instance.snapshot()).toMatchObject({ authenticated: false });
      signInInTerminal("bob@example.com");
      expect(await instance.snapshot()).toMatchObject({ authenticated: true, account: { email: "bob@example.com" } });
    });

    it("picks up a sign-out made in the terminal the next time Claude is used", async () => {
      signInInTerminal("carol@example.com");
      await createIn();
      expect(await instance.snapshot()).toMatchObject({ authenticated: true });
      const recorder = recordEvents(instance.adapter);
      try {
        rmSync(signInFile());
        process.env.FAKE_CLAUDE_SIGNED_OUT_FILE = join(home, "signed-out");
        writeFileSync(process.env.FAKE_CLAUDE_SIGNED_OUT_FILE, "");
        const { turnId } = await instance.adapter.sendTurn({ threadId: "t-signed-out-later", text: "hi" });
        expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: false, stopReason: "auth_required" });
        expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ setup: true });
        expect(await instance.snapshot()).toMatchObject({ authenticated: false });
      } finally {
        recorder.stop();
      }
    });
  });
});

describe("ClaudeDriver billing (fake CLI)", () => {
  const instances: ProviderInstance[] = [];
  const KEY = { billing: "metered", method: "api-key" };
  const LOGIN = { billing: "subscription", method: null };
  const NO_KEY = { unavailable: "No Anthropic API key — open Settings → AI → Providers." };

  const billed = async (id: "claude" | "claudeApi", anthropic: AppConfig["anthropic"]) => {
    const entry = instanceConfigs({ anthropic })[id]!;
    const instance = await ClaudeDriver.create({
      instanceId: id,
      displayName: id,
      enabled: true,
      config: ClaudeDriver.decodeConfig({ ...(entry.config as object | undefined), cli: FAKE_CLI }),
      environment: entry.environment as Record<string, string>,
    });
    instances.push(instance);
    const snapshot = await instance.snapshot();
    return snapshot.state === "available"
      ? { billing: snapshot.billing, method: snapshot.account?.method ?? null }
      : { unavailable: snapshot.reason };
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_AUTH;
    vi.unstubAllEnvs();
    await Promise.all(instances.splice(0).map((instance) => instance.dispose()));
  });

  it.each([
    { every: "on", anthropic: { key: "sk-ant-fixture", everyClaudeBot: true }, claude: KEY, claudeApi: KEY },
    { every: "unset", anthropic: { key: "sk-ant-fixture" }, claude: KEY, claudeApi: KEY },
    { every: "off", anthropic: { key: "sk-ant-fixture", everyClaudeBot: false }, claude: LOGIN, claudeApi: KEY },
    { every: "on, no key", anthropic: { everyClaudeBot: true }, claude: LOGIN, claudeApi: NO_KEY },
    { every: "unset, no key", anthropic: {}, claude: LOGIN, claudeApi: NO_KEY },
    { every: "off, no key", anthropic: { everyClaudeBot: false }, claude: LOGIN, claudeApi: NO_KEY },
  ])("bills each Claude bot on what its turns run on, signed in to claude.ai with every Claude bot $every", async ({ anthropic, claude, claudeApi }) => {
    expect(await billed("claude", anthropic), "plain Claude").toEqual(claude);
    expect(await billed("claudeApi", anthropic), "Claude (API key)").toEqual(claudeApi);
  });

  it("bills a CLI signed in on its own API key per token", async () => {
    process.env.FAKE_CLAUDE_AUTH = "api-key";
    expect(await billed("claude", {})).toEqual(KEY);
  });

  it("never bills on a key the server inherited, which turns strip", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-inherited");
    expect(await billed("claude", {})).toEqual(LOGIN);
  });
});
