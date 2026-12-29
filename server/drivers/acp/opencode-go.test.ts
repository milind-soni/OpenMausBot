import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { readStartupModelCacheEntry, startupModelCachePath, writeStartupModelCache } from "../../startup-model-catalog.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { runtimeNoticeTool } from "../../chat-notices.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import {
  canRunOpenCode,
  catalogFromOpenCodeSession,
  classifyOpenCodeError,
  configuredOpenCodeFolderAction,
  createOpenCodeDriver,
  describeOpenCodeAccountError,
  discoverOpenCodeModels,
  openCodeFreeFallback,
  openCodeLimitFacts,
  openCodeOwnedDirectories,
  openCodePromptUnreachedModel,
  OpenCodeDriver,
  openCodeProviderKeysAllowed,
  openMausOwnsWorkingFolder,
  parseOpenCodeModelsOutput,
  resetOpenCodeModelCache,
  setOpenCodeProviderKeyPolicy,
  surveyOpenCodeEfforts,
} from "./opencode-go.ts";
import { isFreeOfGoLimit, preferredOpenCodeFallback, preferredOpenCodeModel } from "./opencode-free-models.ts";
import { ATTACHMENTS_DIR } from "../../attachments.ts";
import { enginesBinDir, serverInstallFor } from "../../engine-install.ts";
import { registerFallbackPathDir, registerPathDir, resetPathCacheForTests } from "../../env-path.ts";
import { standaloneAssetFor, standaloneEngineDir } from "../../engine-standalone.ts";
import { cloudHomeConfigured } from "../../cloud-home.ts";
import { DATA_DIR, OPENCODE_PROVIDER_ENV } from "../../config.ts";
import * as quietStatus from "./quiet-status.ts";
import { hostedWorkspaceConfigured } from "../../enterprise.ts";
import { TASK_WORKSPACES_DIR, workspaceDir } from "../../workspace.ts";
import type { ModelCatalog, ProviderInstance, SendTurnInput } from "../../contracts.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

const catalog = (...ids: string[]): ModelCatalog => ({
  default: ids[0]!,
  options: ids.map((id) => ({ id, label: id })),
});

describe("OpenCode catalog", () => {
  // `opencode models opencode-go --verbose` from opencode 1.18.27, trimmed to four of its entries.
  it("lists MiniMax M3.1 Flash from OpenCode Go's real model list, with its window and effort levels", () => {
    const verbose = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fixtures", "opencode-1.18.27-models-verbose-go.txt"), "utf8");
    const parsed = parseOpenCodeModelsOutput(verbose);
    expect(parsed?.options.map((option) => option.id)).toEqual(["opencode-go/glm-5.3", "opencode-go/minimax-m3", "opencode-go/minimax-m3.1-flash", "opencode-go/qwen3.8-flash"]);
    expect(parsed?.options[2]).toEqual({
      id: "opencode-go/minimax-m3.1-flash", label: "Go · MiniMax M3.1 Flash", contextWindow: 1_000_000,
      variants: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: expect.any(String) })),
    });
  });
  it("keeps advertised opaque variants without inventing default or mapping minimal", () => {
    const parsed = parseOpenCodeModelsOutput([
      "opencode/reasoner",
      JSON.stringify({ variants: { minimal: {}, "custom/Deep_mode": {}, disabled: { disabled: true } } }, null, 2),
      "opencode/with-default",
      JSON.stringify({ variants: { default: {}, none: {} } }, null, 2),
      "opencode/plain",
      JSON.stringify({ capabilities: { reasoning: false } }, null, 2),
    ].join("\n"));
    expect(parsed?.options[0].variants?.map((option) => option.id)).toEqual(["minimal", "custom/Deep_mode"]);
    expect(parsed?.options[1].variants?.map((option) => option.id)).toEqual(["default", "none"]);
    expect(parsed?.options[2].variants).toBeUndefined();
  });
  it("parses Zen, Go, third-party, and local models using exact CLI slugs", () => {
    const models = parseOpenCodeModelsOutput([
      "openrouter/vendor/model-v2",
      JSON.stringify({ name: "Vendor Model", status: "active" }, null, 2),
      "opencode/big-pickle",
      JSON.stringify({ name: "Big Pickle", status: "active", limit: { context: 1_000_000 }, cost: { input: 0, output: 0 } }, null, 2),
      "opencode-go/minimax-m3",
      JSON.stringify({ name: "MiniMax M3", status: "active" }, null, 2),
      "ollama/qwen3",
      JSON.stringify({ name: "Qwen 3", api: { url: "http://127.0.0.1:11434/v1" } }, null, 2),
      "lmstudio/qwen3-ipv6",
      JSON.stringify({ name: "Qwen 3 IPv6", api: { url: "http://[::1]:1234/v1" } }, null, 2),
      "opencode/retired",
      JSON.stringify({ name: "Retired", status: "deprecated" }, null, 2),
    ].join("\n"));

    expect(models?.default).toBe("opencode/big-pickle");
    expect(models?.options).toEqual([
      expect.objectContaining({ id: "openrouter/vendor/model-v2", label: "OpenRouter · Vendor Model" }),
      expect.objectContaining({
        id: "opencode/big-pickle",
        label: "Zen · Big Pickle",
        contextWindow: 1_000_000,
      }),
      expect.objectContaining({ id: "opencode-go/minimax-m3", label: "Go · MiniMax M3" }),
      expect.objectContaining({ id: "ollama/qwen3", custom: true, loaded: true }),
      expect.objectContaining({ id: "lmstudio/qwen3-ipv6", custom: true, loaded: true }),
    ]);
  });

  it("caches the setup check's catalog probe across snapshots", async () => {
    resetOpenCodeModelCache();
    const discover = vi.fn(async () => catalog("opencode/big-pickle"));

    await expect(canRunOpenCode({}, "counting-opencode", discover)).resolves.toBe(true);
    await expect(canRunOpenCode({}, "counting-opencode", discover)).resolves.toBe(true);

    expect(discover).toHaveBeenCalledOnce();
  });

  it("shares pending and settled setup checks only for equivalent provider environments", async () => {
    resetOpenCodeModelCache();
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const load = vi.fn(async (env: Record<string, string | undefined>) => {
      await pending;
      if (env.NANO_GPT_API_KEY === "fixture-b") throw new Error("offline");
      return catalog("provider/a");
    });
    const a = { HOME: tmpdir(), NANO_GPT_API_KEY: "fixture-a" };
    const b = { ...a, NANO_GPT_API_KEY: "fixture-b" };
    const ready = (env: typeof a, allow = ["HOME", "NANO_GPT_API_KEY"]) => canRunOpenCode(env, FAKE_CLI, load, allow);
    try {
      const first = ready(b);
      clock.mockReturnValue(40_000);
      const checks = [first, ready(a), ready({ NANO_GPT_API_KEY: a.NANO_GPT_API_KEY, HOME: a.HOME }, ["NANO_GPT_API_KEY", "HOME"]), ready(b)];
      release();
      expect(await Promise.all(checks)).toEqual([false, true, true, false]);
      clock.mockReturnValue(69_999);
      expect(await ready(a)).toBe(true);
      expect(await ready(b)).toBe(false);
      expect(load).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(70_000);
      expect(await ready(b)).toBe(false);
      expect(load).toHaveBeenCalledTimes(3);
      resetOpenCodeModelCache();
      expect(await ready(b)).toBe(false);
      expect(load).toHaveBeenCalledTimes(4);
    } finally {
      release();
      clock.mockRestore();
      resetOpenCodeModelCache();
    }
  });

  it("checks readiness again for a different config, login or boxed provider allowance", async () => {
    resetOpenCodeModelCache();
    const env = { HOME: tmpdir(), NANO_GPT_API_KEY: "fixture" };
    const load = vi.fn(async () => ({ default: "", options: [] }));
    const cli = "configured-opencode";
    await canRunOpenCode(env, cli, load);
    for (const change of [
      { XDG_DATA_HOME: "data" }, { XDG_CONFIG_HOME: "config" }, { OPENCODE_CONFIG: "other.json" },
      { OPENCODE_CONFIG_CONTENT: '{"model":"provider/other"}' }, { OPENCODE_AUTH_CONTENT: '{"provider":{"key":"fixture"}}' },
    ]) await canRunOpenCode({ ...env, ...change }, cli, load);
    await canRunOpenCode(env, cli, load, ["NANO_GPT_API_KEY"]);
    expect(load).toHaveBeenCalledTimes(7);
    resetOpenCodeModelCache();
  });

  it("accepts header-only output from older CLIs and rejects malformed lines", () => {
    const models = parseOpenCodeModelsOutput([
      "Available models",
      "opencode/big-pickle",
      "bad model/with space",
      "openrouter/anthropic/claude-sonnet-5",
    ].join("\n"));

    expect(models?.options.map((option) => option.id)).toEqual([
      "opencode/big-pickle",
      "openrouter/anthropic/claude-sonnet-5",
    ]);
  });

  it("skips edit discovery when opencode.json is absent", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-no-opencode-config-"));
    let calls = 0;
    const driver = createOpenCodeDriver(async () => {
      calls++;
      return catalog("opencode/big-pickle");
    }, { everyMs: Infinity, liveLists: [] });
    const instance = await driver.create({
      instanceId: "opencode-missing-config", displayName: "OpenCode",
      environment: { XDG_CONFIG_HOME: home }, enabled: true, config: driver.defaultConfig(),
    });
    try {
      const before = calls;
      await Promise.all([instance.prepareModelList!(), instance.prepareModelList!()]);
      expect(calls).toBe(before);
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refreshes the same instance catalog on each explicit refresh", async () => {
    let calls = 0;
    const driver = createOpenCodeDriver(async () => {
      calls += 1;
      const id = calls === 1
        ? "opencode/big-pickle"
        : calls === 2
          ? "opencode-go/extra-two"
          : "openrouter/vendor/extra-three";
      return catalog(id);
    });
    const instance = await driver.create({
      instanceId: "opencode-refresh",
      displayName: "OpenCode",
      environment: {},
      enabled: true,
      config: driver.defaultConfig(),
    });

    expect(instance.models.default).toBe("opencode/big-pickle");
    expect(instance.models.options.some((option) => option.custom)).toBe(false);
    await instance.refreshModels?.();
    expect(instance.models.options.some((option) => option.id === "opencode-go/extra-two" && !option.custom)).toBe(true);
    await instance.refreshModels?.();
    expect(instance.models.options.some((option) => option.id === "openrouter/vendor/extra-three" && !option.custom)).toBe(true);
    await instance.dispose();
  });

  it("keeps the driver optional and declares the OpenCode CLI setup", () => {
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    expect(driver.driverKind).toBe("opencodeGo");
    expect(driver.metadata.displayName).toBe("OpenCode");
    expect(driver.decodeConfig(undefined)).toEqual({ cli: "opencode", fullAuto: false, workspace: undefined });
    expect(driver.install?.docsUrl).toContain("opencode.ai");
    expect(driver.install?.signInCommand).toBe("opencode auth login");
  });

  it("offers no invented model before OpenCode answers", () => {
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    expect(driver.models).toEqual({ default: "", options: [] });
  });

  it("recognizes an OpenCode Go login stored by the CLI", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-auth-"));
    const authDir = join(scratch, "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({
      "opencode-go": { type: "api", key: "stored-secret" },
    }));
    const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
    const instance = await driver.create({
      instanceId: "opencode-auth",
      displayName: "OpenCode",
      environment: { XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("finds the CLI's login at ~/.local/share on every platform, macOS included", async () => {
    // No XDG override on purpose: `opencode auth list` on macOS prints ~/.local/share/opencode/auth.json.
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-home-"));
    const authDir = join(scratch, ".local", "share", "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({
      "opencode-go": { type: "api", key: "stored-secret" },
    }));
    const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
    const instance = await driver.create({
      instanceId: "opencode-home-auth",
      displayName: "OpenCode",
      environment: { HOME: scratch, USERPROFILE: scratch, XDG_DATA_HOME: "", OPENCODE_API_KEY: "" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("recognizes an existing OpenCode Zen login", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-oauth-"));
    const authDir = join(scratch, "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({
      opencode: { type: "oauth", access: "acc-token", refresh: "ref-token" },
    }));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-oauth-auth",
      displayName: "OpenCode",
      environment: { XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("treats OpenCode's anonymous free catalog as runnable without a saved key", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-free-"));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-free",
      displayName: "OpenCode",
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        XDG_DATA_HOME: join(scratch, "data"),
        FAKE_ACP_MODELS: "opencode/big-pickle",
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("runs a Zen model through ACP using the exact discovered id", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-zen-only-"));
    const authDir = join(scratch, "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({
      opencode: { type: "api", key: "zen-only-secret" },
    }));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-zen-only",
      displayName: "OpenCode",
      environment: {
        XDG_DATA_HOME: scratch,
        OPENCODE_API_KEY: "",
        FAKE_ACP_MODELS: "opencode/big-pickle",
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({
        threadId: "t-opencode-zen-only",
        text: "hello",
        model: "opencode/big-pickle",
      });
      const done = await recorder.until((event) => event.type === "turn.completed");
      expect(done).toMatchObject({ ok: true });
      expect(recorder.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "session.started", model: "opencode/big-pickle" }),
      ]));
    } finally {
      recorder.stop();
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  describe("work OpenCode goes on with after its turn", () => {
    // OpenCode 2.3+ moves a shell command still running at its timeout to the background, and its finish wakes a turn
    // that no session/prompt asked for. Only deleting the session ends its background jobs.
    const scratches: string[] = [];
    afterEach(async () => { for (const dir of scratches.splice(0)) await removeTempDir(dir); });
    const start = async (id: string, extra: Record<string, string> = {}) => {
      const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-background-"));
      scratches.push(scratch);
      mkdirSync(join(scratch, "opencode"), { recursive: true });
      writeFileSync(join(scratch, "opencode", "auth.json"), JSON.stringify({ opencode: { type: "api", key: "zen-secret" } }));
      const files = { woken: join(scratch, "woken"), rpc: join(scratch, "rpc.jsonl"), dump: join(scratch, "dump.json") };
      const instance = await createOpenCodeDriver(async () => catalog("opencode/big-pickle")).create({
        instanceId: id,
        displayName: "OpenCode",
        environment: { XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "", FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_MODE: "background-wake",
          FAKE_ACP_WOKEN_FILE: files.woken, FAKE_ACP_RPC_APPEND_FILE: files.rpc, FAKE_ACP_DUMP: files.dump, FAKE_ACP_STEP_MS: "100", ...extra },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: true },
      });
      const calls = () => existsSync(files.rpc)
        ? readFileSync(files.rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; method: string; sessionId?: string }) : [];
      const steps = () => existsSync(files.woken) ? readFileSync(files.woken, "utf8").trim().split("\n").length : 0;
      const ask = async (threadId: string, text: string) => {
        const { turnId } = await instance.adapter.sendTurn({ threadId, text, model: "opencode/big-pickle" });
        return recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      };
      const recorder = recordEvents(instance.adapter);
      return { instance, recorder, files, calls, steps, ask };
    };
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(check()).toBe(true);
    };
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const promptedSession = (calls: () => Array<{ method: string; sessionId?: string }>) =>
      calls().filter((call) => call.method === "session/prompt").at(-1)?.sessionId;

    it("ends a turn its background command wakes between ours, keeps the history in a fork, and drops its output", async () => {
      const { instance, recorder, calls, steps, ask } = await start("opencode-background-wake");
      const threadId = "t-opencode-background-wake";
      try {
        expect(await ask(threadId, "build it")).toMatchObject({ ok: true });
        expect(JSON.stringify(recorder.events)).toContain("build started");
        const session = promptedSession(calls)!;
        await until(() => calls().some((call) => call.method === "session/close" && call.sessionId === `${session}-fork`));
        const methods = calls().map((call) => `${call.method} ${call.sessionId ?? ""}`.trim());
        expect(methods.slice(methods.indexOf(`session/fork ${session}`))).toEqual(expect.arrayContaining([
          `session/delete ${session}`, `session/close ${session}-fork`]));
        // The woken turn stops once its session is deleted, and nothing of it reached the chat.
        const woken = steps();
        expect(woken).toBeGreaterThan(0);
        await pause(400);
        expect(steps()).toBe(woken);
        expect(JSON.stringify(recorder.events)).not.toContain("WOKEN");
        expect(recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);

        const second = await ask(threadId, "and now?");
        expect(second).toMatchObject({ ok: true });
        expect(JSON.stringify(recorder.events.filter((event) => "turnId" in event && event.turnId === second.turnId))).toContain("second answer");
        // The thread goes on in the fork, loaded again with the bot's own MCP servers.
        expect(calls().filter((call) => call.method === "session/load").at(-1)?.sessionId).toBe(`${session}-fork`);
        expect(promptedSession(calls)).toBe(`${session}-fork`);
        expect(recorder.events).toEqual(expect.arrayContaining([expect.objectContaining({ type: "session.started", turnId: second.turnId, sessionId: `${session}-fork` })]));
        expect(JSON.stringify(recorder.events)).not.toContain("WOKEN");
      } finally {
        recorder.stop();
        await instance.dispose();
      }
    });

    it("ends the session's background work when the person stops the turn, before it can wake a turn", async () => {
      // The job wakes its turn 1.5 s after it starts, unless its session is deleted first.
      const { instance, recorder, calls, steps, ask } = await start("opencode-background-stop", { FAKE_ACP_WAKE_MS: "1500" });
      const threadId = "t-opencode-background-stop";
      try {
        const { turnId } = await instance.adapter.sendTurn({ threadId, text: "build it STOP_ME", model: "opencode/big-pickle" });
        await until(() => JSON.stringify(recorder.events).includes("build started"));
        const startedAt = Date.now();
        await instance.adapter.interruptTurn(threadId);
        expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ stopReason: "cancelled" });
        const session = promptedSession(calls)!;
        await until(() => calls().some((call) => call.method === "session/delete" && call.sessionId === session));
        expect(calls().some((call) => call.method === "session/fork" && call.sessionId === session)).toBe(true);
        await pause(Math.max(0, 1_800 - (Date.now() - startedAt)));
        expect(steps()).toBe(0);
        // The next message goes on in the fork.
        expect(await ask(threadId, "go on")).toMatchObject({ ok: true });
        expect(promptedSession(calls)).toBe(`${session}-fork`);
        expect(JSON.stringify(recorder.events)).not.toContain("WOKEN");
      } finally {
        recorder.stop();
        await instance.dispose();
      }
    });

    it("leaves an OpenCode that cannot fork and delete sessions as it is", async () => {
      const { instance, recorder, calls, steps, ask } = await start("opencode-background-no-fork", { FAKE_ACP_NO_FORK: "1" });
      const threadId = "t-opencode-background-no-fork";
      try {
        expect(await ask(threadId, "build it")).toMatchObject({ ok: true });
        const session = promptedSession(calls)!;
        await until(() => steps() > 0);
        expect(await ask(threadId, "and now?")).toMatchObject({ ok: true });
        expect(promptedSession(calls)).toBe(session);
        expect(calls().filter((call) => ["session/fork", "session/delete", "session/close"].includes(call.method))).toEqual([]);
      } finally {
        recorder.stop();
        await instance.dispose();
      }
    });

    it("starts OpenCode without the person's own CLAUDE.md instructions", async () => {
      const { instance, recorder, files, ask } = await start("opencode-no-claude-md");
      try {
        expect(await ask("t-opencode-no-claude-md", "hello")).toMatchObject({ ok: true });
        const env = (JSON.parse(readFileSync(files.dump, "utf8")) as { env: Record<string, string> }).env;
        expect(env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT).toBe("1");
      } finally {
        recorder.stop();
        await instance.dispose();
      }
    });
  });

  it("classifies ACP's standard authentication error", () => {
    expect(classifyOpenCodeError({ code: -32000 })).toBe("invalid_credentials");
  });

  // Recorded from opencode 1.18.27 (ACP, bogus OPENCODE_API_KEY, free big-pickle) and 2.0.20 (paid default);
  // the funds text is a paid Zen model's, the subscription text Zen Go's HTTP refusal.
  const apiError = (message: string) => Object.assign(new Error(`${message} (session/prompt, service: session, APIError)`), {
    code: -32603, data: { service: "session", errorName: "APIError" },
  });
  it.each([
    ["Internal error: Invalid API key.", "invalid_credentials"],
    // OpenRouter's refusal of an unknown key, through opencode 1.18.27
    ["Internal error: User not found.", "invalid_credentials"],
    ["Internal error: Insufficient account funds.", "insufficient_funds"],
    ["Internal error: An active OpenCode Go subscription is required", "inactive_subscription"],
    ["Internal error: Monthly usage limit reached for this key", "quota_or_region_restriction"],
    ["Internal error: FreeUsageLimitError: free models are limited today", "quota_or_region_restriction"],
    ["Internal error: GoUsageLimitError: the Go allowance is used up", "quota_or_region_restriction"],
  ] as const)("classifies the real APIError %s", (message, expected) => {
    expect(classifyOpenCodeError(apiError(message))).toBe(expected);
  });

  it.each([
    "Internal error: Rate limit exceeded",
    "Internal error: Rate limit reached for model openai/gpt-4o-mini in organization org-x",
    "Internal error: 429 Too Many Requests: rate limit has been exceeded, retry in 20s",
  ])("leaves a transient rate limit unclassified: %s", (message) => {
    expect(classifyOpenCodeError(apiError(message))).toBeUndefined();
  });

  it.each([
    // opencode 1.19.4, then 1.18.27, with the model server's port closed
    "Internal error: Cannot connect to API: ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
    "Internal error: Cannot connect to API: Unable to connect. Is the computer able to access the url?",
    "Internal error: ConnectionRefused: Unable to connect. Is the computer able to access the url?",
  ])("knows a prompt that never reached its model: %s", (message) => {
    expect(openCodePromptUnreachedModel(apiError(message))).toBe(true);
  });

  // OpenCode 2.2.5's ACP answer for a model declared under a provider it has no SDK package for.
  it("knows a model OpenCode has no route to never got the prompt", () => {
    expect(openCodePromptUnreachedModel(Object.assign(
      new Error("Internal error: Unsupported package for chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017: unknown (session/prompt, service: session, provider.no-route)"),
      { code: -32603, data: { service: "session", errorName: "provider.no-route" } },
    ))).toBe(true);
    expect(classifyOpenCodeError({ code: -32603, data: { service: "session", errorName: "provider.no-route" } })).toBeUndefined();
  });

  it.each([
    apiError("Internal error: Invalid API key."),
    apiError("Internal error: socket hang up"),
    // Only OpenCode's refusal wording is proven; other connect failures stay ordinary errors
    apiError("Internal error: Cannot connect to API: Connect Timeout Error"),
    Object.assign(new Error("Cannot connect to API: ECONNREFUSED"), { code: -32602 }),
    new Error("ECONNREFUSED"),
  ])("does not take another prompt error as unreached: %s", (error) => {
    expect(openCodePromptUnreachedModel(error)).toBe(false);
  });

  // A Go subscriber can still run out of Zen's free models: the paid Go and Zen models on the same login keep working,
  // so that refusal holds only the free model, never the whole OpenCode account.
  it.each([
    ['AI_APICallError: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go', "model"],
    ["Internal error: FreeUsageLimitError: free models are limited today", "model"],
    ['OpenCode reached a usage limit (“Free usage limit reached. Free models work in OpenCode”) and is waiting it out without replying, so this turn was stopped.', "model"],
    // A limit that names no provider reaches the whole account; a Go refusal does too when no catalog lists its models
    // (the Go-scoped reads are covered with a catalog below).
    ["Internal error: Monthly usage limit reached for this key", "engine"],
    ["Internal error: GoUsageLimitError: the Go allowance is used up", "engine"],
    ["GoUsageLimitError: usage limit reached", "engine"],
  ] as const)("reads how far the usage limit reaches: %s", (message, expected) => {
    expect(openCodeLimitFacts(message).limit).toBe(expected);
  });

  it("holds a provider's free models together, never a paid Go model", () => {
    // The catalog reports Zen's free models at cost 0; a Go model is paid.
    const catalog = parseOpenCodeModelsOutput([
      "opencode/big-pickle", JSON.stringify({ cost: { input: 0, output: 0 } }),
      "opencode-go/deepseek-v4.1-flash", JSON.stringify({ cost: { input: 1, output: 2 } }),
    ].join("\n"));
    const said = 'AI_APICallError: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go';
    const facts = openCodeLimitFacts(said, "opencode/deepseek-v4.1-flash-free", catalog!);
    expect(facts.limit).toBe("model");
    expect(facts.limitModels).toEqual(expect.arrayContaining(["opencode/deepseek-v4.1-flash-free", "opencode/big-pickle"]));
    expect(facts.limitModels).not.toContain("opencode-go/deepseek-v4.1-flash");
    expect(openCodeLimitFacts(said), "a refusal that names no model holds just the model scope").toEqual({ limit: "model" });
  });

  // OpenCode Go's weekly allowance is the Go subscription's alone: Zen's free models on the same login keep working, so a
  // free model there is still a backup when a Go model runs out.
  it("holds only the Go models when a Go model meets the Go allowance, never Zen's free models", () => {
    const catalog = parseOpenCodeModelsOutput([
      "opencode/deepseek-v4.1-flash-free", JSON.stringify({ cost: { input: 0, output: 0 } }),
      "opencode-go/glm-5.3", JSON.stringify({ cost: { input: 1, output: 2 } }),
      "opencode-go/minimax-m3", JSON.stringify({ cost: { input: 1, output: 2 } }),
    ].join("\n"))!;
    for (const said of ["OpenCode Go weekly usage limit reached", "Internal error: GoUsageLimitError: the Go allowance is used up"]) {
      const facts = openCodeLimitFacts(said, "opencode-go/minimax-m3", catalog);
      expect(facts.limit, said).toBe("model");
      expect(facts.limitModels).toEqual(expect.arrayContaining(["opencode-go/minimax-m3", "opencode-go/glm-5.3"]));
      expect(facts.limitModels).not.toContain("opencode/deepseek-v4.1-flash-free");
    }
    // The refusal names Go even when the session's selected model says otherwise (a session-level fallback ran a Go
    // model): the Go subscription's models are held, and Zen's keep working.
    const misread = openCodeLimitFacts("OpenCode Go weekly usage limit reached", "opencode/big-pickle", catalog);
    expect(misread).toEqual({ limit: "model", limitModels: expect.arrayContaining(["opencode-go/glm-5.3", "opencode-go/minimax-m3"]) });
    expect(misread.limitModels).not.toContain("opencode/big-pickle");
    // A Go refusal seen with no model selected still holds just the Go models the catalog lists.
    expect(openCodeLimitFacts("Internal error: GoUsageLimitError: the Go allowance is used up", undefined, catalog))
      .toEqual({ limit: "model", limitModels: ["opencode-go/glm-5.3", "opencode-go/minimax-m3"] });
  });

  it("leaves the Go plan's free models out of a Go limit", () => {
    const catalog = parseOpenCodeModelsOutput([
      "opencode-go/beam-contributor", JSON.stringify({ cost: { input: 0, output: 0 } }),
      "opencode-go/iceman-contributor-free", JSON.stringify({ cost: { input: 0, output: 0 } }),
      "opencode-go/muse-spark-1.3-contributor", JSON.stringify({ cost: { input: 0.1, output: 0.2 } }),
      "opencode-go/glm-5.3", JSON.stringify({ cost: { input: 1, output: 2 } }),
    ].join("\n"))!;
    const said = "OpenCode Go weekly usage limit reached";
    const paid = ["opencode-go/glm-5.3", "opencode-go/muse-spark-1.3-contributor"];
    expect(openCodeLimitFacts(said, "opencode-go/glm-5.3", catalog).limitModels?.toSorted()).toEqual(paid);
    // The list a restart or OpenCode 2 gives has no prices.
    const unpriced = { default: "", options: catalog.options };
    expect(openCodeLimitFacts(said, "opencode-go/glm-5.3", undefined, unpriced).limitModels?.toSorted()).toEqual(paid);
    expect(openCodeLimitFacts(said, "opencode-go/beam-contributor", catalog).limitModels, "the model that was refused is held, free or not")
      .toContain("opencode-go/beam-contributor");
  });

  it("never widens a Go limit to the account when every listed Go model is free", () => {
    const catalog = parseOpenCodeModelsOutput([
      "opencode/big-pickle", JSON.stringify({ cost: { input: 0, output: 0 } }),
      "opencode-go/beam-contributor", JSON.stringify({ cost: { input: 0, output: 0 } }),
    ].join("\n"))!;
    for (const model of ["opencode/big-pickle", undefined]) {
      expect(openCodeLimitFacts("OpenCode Go weekly usage limit reached", model, catalog))
        .toEqual({ limit: "model", limitModels: ["opencode-go/beam-contributor"] });
    }
  });

  it("holds a Go model that was free once its listing prices it", () => {
    const priced = parseOpenCodeModelsOutput([
      "opencode-go/beam-contributor", JSON.stringify({ cost: { input: 1, output: 2 } }),
      "opencode-go/glm-5.3", JSON.stringify({ cost: { input: 1, output: 2 } }),
    ].join("\n"))!;
    expect(isFreeOfGoLimit("opencode-go/beam-contributor", priced)).toBe(false);
    expect(isFreeOfGoLimit("opencode-go/beam-contributor")).toBe(true);
    expect(isFreeOfGoLimit("opencode-go/glm-5.3")).toBe(false);
    expect(openCodeLimitFacts("GoUsageLimitError", "opencode-go/glm-5.3", priced).limitModels).toContain("opencode-go/beam-contributor");
    expect(openCodeLimitFacts("GoUsageLimitError", "opencode-go/glm-5.3", undefined, priced).limitModels, "while the list is read again")
      .toContain("opencode-go/beam-contributor");
  });

  // A usage limit on one provider's key holds that provider's models: Zen, OpenRouter and the other providers the
  // instance serves share nothing with it.
  it("holds a limit on one provider's key to that provider's models", () => {
    const catalog = parseOpenCodeModelsOutput([
      "opencode/big-pickle", JSON.stringify({ cost: { input: 1, output: 2 } }),
      "openrouter/anthropic/claude-sonnet-5", JSON.stringify({ cost: { input: 1, output: 2 } }),
      "openrouter/openai/gpt-6", JSON.stringify({ cost: { input: 1, output: 2 } }),
      "opencode-go/minimax-m3", JSON.stringify({ cost: { input: 1, output: 2 } }),
      "ollama_cloud/qwen3-coder", JSON.stringify({}),
    ].join("\n"))!;
    const facts = openCodeLimitFacts("Internal error: Monthly usage limit reached for this key", "openrouter/openai/gpt-6", catalog);
    expect(facts.limit).toBe("model");
    expect(facts.limitModels).toEqual(expect.arrayContaining(["openrouter/openai/gpt-6", "openrouter/anthropic/claude-sonnet-5"]));
    expect(facts.limitModels).not.toContain("opencode/big-pickle");
    expect(facts.limitModels).not.toContain("opencode-go/minimax-m3");
    // A lowercase "go" in another provider's refusal is not the Go subscription's limit.
    expect(openCodeLimitFacts("Internal error: go to your dashboard, monthly usage limit reached", "openrouter/openai/gpt-6", catalog).limitModels)
      .toEqual(expect.arrayContaining(["openrouter/openai/gpt-6", "openrouter/anthropic/claude-sonnet-5"]));
    // A limit met on a model of an unknown provider still holds just that model, never the account.
    expect(openCodeLimitFacts("Internal error: Monthly usage limit reached for this key", "unlisted/one-off", catalog))
      .toEqual({ limit: "model", limitModels: ["unlisted/one-off"] });
  });

  it("classifies OpenCode 2's authentication refusal and leaves real internal errors alone", () => {
    expect(classifyOpenCodeError({ code: -32000, message: "Authentication required: provider authentication required", data: {} }))
      .toBe("invalid_credentials");
    expect(classifyOpenCodeError(Object.assign(new Error("Internal error: OpenCode service failure"), {
      code: -32603, data: { details: "OpenCode service failure" },
    }))).toBeUndefined();
    expect(classifyOpenCodeError(apiError("Internal error: socket hang up"))).toBeUndefined();
  });

  // index.ts keeps only the first 160 characters of a chat error.
  it.each(["invalid_credentials", "insufficient_funds", "inactive_subscription", "quota_or_region_restriction"] as const)(
    "words %s briefly and names the provider that refused",
    (code) => {
      for (const model of [undefined, "opencode/big-pickle", "opencode-go/minimax-m3", "openrouter/openai/gpt-4o-mini",
        "anthropic/claude-sonnet-5", `${"very-long-provider-name".repeat(4)}/model`]) {
        const text = describeOpenCodeAccountError(code, model);
        expect(text.length, `${code} ${model}`).toBeLessThanOrEqual(160);
        if (model?.startsWith("openrouter/")) {
          expect(text).toContain("OpenRouter");
          expect(text).not.toMatch(/Zen|OpenCode Go|Settings → AI/u);
        }
        if (model?.startsWith("anthropic/")) expect(text).toContain("Anthropic");
      }
    },
  );

  it("points a rejected Zen key at the key OpenMaus saves", () => {
    expect(describeOpenCodeAccountError("invalid_credentials", "opencode/big-pickle")).toContain("Settings → AI → Providers");
    for (const model of [undefined, "opencode/big-pickle", "opencode-go/minimax-m3"]) {
      expect(describeOpenCodeAccountError("invalid_credentials", model)).not.toContain("opencode auth login");
    }
    expect(describeOpenCodeAccountError("insufficient_funds", "opencode/big-pickle")).toContain("Zen");
    expect(describeOpenCodeAccountError("inactive_subscription", "opencode-go/minimax-m3")).toContain("OpenCode Go subscription");
  });

  it("on a Cloud, sends another provider's refused key to Settings, not a terminal", () => {
    for (const model of ["openrouter/openai/gpt-4o-mini", "venice/llama-3.3-70b", `${"very-long-provider-name".repeat(4)}/model`]) {
      const cloud = describeOpenCodeAccountError("invalid_credentials", model, { cloudHome: true });
      expect(cloud).not.toContain("opencode auth login");
      expect(cloud).toContain("Save it under Keys for other OpenCode providers in Settings → AI.");
      expect(cloud.length, model).toBeLessThanOrEqual(160);
      expect(describeOpenCodeAccountError("invalid_credentials", model, { cloudHome: false })).toContain("opencode auth login");
    }
  });

  it("passes the person's provider keys through, as the CLI would see them", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-go-"));
    try {
      const dump = join(scratch, "env.json");
      const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
      const instance = await driver.create({
        instanceId: "opencode-go",
        displayName: "OpenCode",
        environment: {
          OPENCODE_API_KEY: "secret-value",
          OPENAI_API_KEY: "openai-shell-key",
          ANTHROPIC_API_KEY: "anthropic-shell-key",
          GEMINI_API_KEY: "gemini-shell-key",
          CLINE_API_KEY: "cline-provider-key",
          XAI_API_KEY: "saved-for-grok",
          MISTRAL_API_KEY: "saved-for-mistral",
          OMB_ANTHROPIC_API_KEY: "workspace-anthropic",
          FAKE_ACP_DUMP: dump,
        },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      await instance.snapshot();
      const child = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(child.env.OPENCODE_API_KEY).toBe("secret-value");
      expect(child.env.OPENAI_API_KEY).toBe("openai-shell-key");
      expect(child.env.ANTHROPIC_API_KEY).toBe("anthropic-shell-key");
      expect(child.env.GEMINI_API_KEY).toBe("gemini-shell-key");
      expect(child.env.CLINE_API_KEY).toBe("cline-provider-key");
      expect(child.env.XAI_API_KEY).toBeUndefined();
      expect(child.env.MISTRAL_API_KEY).toBeUndefined();
      expect(child.env.OMB_ANTHROPIC_API_KEY).toBeUndefined();
      await instance.dispose();
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("allows provider keys only where the server's environment is one person's own", () => {
    const own = { cloudHome: false, hostedWorkspace: false, organisationManaged: false, sharedSignIn: false };
    expect(openCodeProviderKeysAllowed(own)).toBe(true);
    for (const key of Object.keys(own) as Array<keyof typeof own>) {
      expect(openCodeProviderKeysAllowed({ ...own, [key]: true }), key).toBe(false);
    }
  });

  it("is wired in index.ts before the first catalog probe, with the sign-in list", () => {
    const source = readFileSync(new URL("../../index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const wired = source.indexOf("setOpenCodeProviderKeyPolicy(openCodeKeysAllowed);");
    const firstLoad = source.indexOf("await registry.load(providerConfigs(), decorateHostedProvider);");
    expect(wired).toBeGreaterThan(0);
    expect(firstLoad).toBeGreaterThan(wired);
    expect(source.match(/setOpenCodeProviderKeyPolicy\(/g)).toHaveLength(1);
    const policy = source.slice(source.indexOf("const openCodeKeysAllowed = "), wired);
    expect(policy).toContain("sharedSignIn: sharedSignIn(signInAllowList())");
    expect(policy).toContain("cloudHome: Boolean(CLOUD_HOME)");
    expect(policy).toContain("hostedWorkspace: HOSTED_WORKSPACE");
    expect(policy).toContain("organisationManaged: openCodeOrganisationManaged()");
    expect(source).toContain("openCodeOrganisationManaged = () => managedPolicy.current() !== null || managedDesktop.enrolled();");
  });

  it("keeps the server's own provider keys out on a Cloud home or a managed desktop", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-managed-"));
    setOpenCodeProviderKeyPolicy(() => false);
    for (const key of OPENCODE_PROVIDER_ENV) vi.stubEnv(key, `operator-${key}`);
    try {
      const dump = join(scratch, "env.json");
      const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
      const instance = await driver.create({
        instanceId: "opencode-managed",
        displayName: "OpenCode",
        environment: { OPENCODE_API_KEY: "secret-value", FAKE_ACP_DUMP: dump },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      await instance.snapshot();
      const child = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(child.env.OPENCODE_API_KEY).toBe("secret-value");
      for (const key of OPENCODE_PROVIDER_ENV) expect(child.env[key], key).toBeUndefined();
      await instance.dispose();
    } finally {
      vi.unstubAllEnvs();
      setOpenCodeProviderKeyPolicy(() => !cloudHomeConfigured() && !hostedWorkspaceConfigured());
      await removeTempDir(scratch);
    }
  });

  it("lets the owner's saved provider keys through on a Cloud home, and only those", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-own-keys-"));
    setOpenCodeProviderKeyPolicy(() => false);
    for (const key of OPENCODE_PROVIDER_ENV) vi.stubEnv(key, `operator-${key}`);
    try {
      const dump = join(scratch, "env.json");
      const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
      const instance = await driver.create({
        instanceId: "opencode-own-keys",
        displayName: "OpenCode",
        environment: {
          ANTHROPIC_API_KEY: "owner-anthropic",
          VENICE_API_KEY: "owner-venice",
          // Saved with the very value the server also holds: still saved.
          GEMINI_API_KEY: "operator-GEMINI_API_KEY",
          FAKE_ACP_DUMP: dump,
        },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      await instance.snapshot();
      const child = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(child.env.ANTHROPIC_API_KEY).toBe("owner-anthropic");
      expect(child.env.VENICE_API_KEY).toBe("owner-venice");
      expect(child.env.GEMINI_API_KEY).toBe("operator-GEMINI_API_KEY");
      for (const key of OPENCODE_PROVIDER_ENV.filter((name) => name !== "ANTHROPIC_API_KEY" && name !== "GEMINI_API_KEY")) {
        expect(child.env[key], key).toBeUndefined();
      }
      await instance.dispose();
    } finally {
      vi.unstubAllEnvs();
      setOpenCodeProviderKeyPolicy(() => !cloudHomeConfigured() && !hostedWorkspaceConfigured());
      await removeTempDir(scratch);
    }
  });
});

describe("OpenCode catalog discovery from the ACP session", () => {
  afterEach(() => {
    resetOpenCodeModelCache();
    vi.unstubAllEnvs();
  });

  // Recorded from `opencode acp` session/new in empty homes: V1 1.18.27 names models "OpenCode Zen/…", V2 2.0.20 "opencode/…".
  const V1_SESSION = { sessionId: "ses_v1", configOptions: [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "opencode/big-pickle", options: [
      { value: "opencode/big-pickle", name: "OpenCode Zen/Big Pickle" },
      { value: "opencode/mimo-v2.5-free", name: "OpenCode Zen/MiMo V2.5 Free" },
      { value: "opencode/nemotron-3.5-lightning-free", name: "OpenCode Zen/Nemotron 3.5 Lightning Free" },
    ] },
    { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "build", options: [{ value: "build", name: "build" }] },
  ] };
  const V2_SESSION = { sessionId: "ses_v2", configOptions: [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "opencode/longcat-2.5-preview-free", options: [
      { value: "opencode/big-pickle", name: "opencode/Big Pickle" },
      { value: "opencode/longcat-2.5-preview-free", name: "opencode/LongCat 2.5 Preview Free" },
    ] },
  ] };

  it("reads the session's own catalog on OpenCode 1 and 2", () => {
    expect(catalogFromOpenCodeSession(V1_SESSION)).toEqual({
      current: "opencode/big-pickle",
      options: [
        { id: "opencode/big-pickle", label: "Zen · Big Pickle" },
        { id: "opencode/mimo-v2.5-free", label: "Zen · MiMo V2.5 Free" },
        { id: "opencode/nemotron-3.5-lightning-free", label: "Zen · Nemotron 3.5 Lightning Free" },
      ],
    });
    expect(catalogFromOpenCodeSession(V2_SESSION)?.options[1]).toEqual({
      id: "opencode/longcat-2.5-preview-free", label: "Zen · LongCat 2.5 Preview Free",
    });
    expect(catalogFromOpenCodeSession({ configOptions: [] })).toBeNull();
  });

  it("prefers OpenCode's own pick when it is free, and a free model when it is not", () => {
    const offered = ["opencode/claude-sonnet-5-5", "opencode/big-pickle", "opencode/longcat-2.5-preview-free"];
    expect(preferredOpenCodeModel(offered, "opencode/longcat-2.5-preview-free")).toBe("opencode/longcat-2.5-preview-free");
    expect(preferredOpenCodeModel(offered, "opencode/claude-sonnet-5-5")).toBe("opencode/longcat-2.5-preview-free");
    const catalog = parseOpenCodeModelsOutput(["opencode/big-pickle", JSON.stringify({ cost: { input: 0, output: 0 } })].join("\n"));
    expect(preferredOpenCodeModel(offered, "opencode/big-pickle", catalog!)).toBe("opencode/big-pickle");
    expect(preferredOpenCodeModel(["anthropic/claude-sonnet-5", "openai/gpt-6"], "openai/gpt-6")).toBe("openai/gpt-6");
    expect(preferredOpenCodeModel([], null)).toBe("");
  });

  it("never puts another model in the place of a paid, local or other provider's one", () => {
    const offered = ["opencode/claude-sonnet-5-5", "opencode/deepseek-v4.1-flash-free"];
    for (const wanted of ["opencode-go/deepseek-v4.1-flash", "opencode/claude-haiku-4", "openrouter/meta-llama/llama-3.3-70b-free", "ollama/qwen3"]) {
      expect(preferredOpenCodeFallback(offered, "opencode/claude-sonnet-5-5", "opencode/deepseek-v4.1-flash-free", wanted), wanted).toBeNull();
    }
    expect(preferredOpenCodeFallback(offered, "opencode/claude-sonnet-5-5", "opencode/deepseek-v4.1-flash-free"))
      .toBe("opencode/deepseek-v4.1-flash-free");
  });

  it("puts only a free model of OpenCode's in the place of a free one", () => {
    const offered = ["opencode/claude-sonnet-5-5", "ollama/qwen3", "opencode/big-pickle", "opencode/deepseek-v4.1-flash-free"];
    for (const wanted of ["opencode/north-nano-code-free", "opencode-go/beam-contributor"]) {
      expect(preferredOpenCodeFallback(offered, "opencode/claude-sonnet-5-5", "opencode/claude-sonnet-5-5", wanted), wanted).toBe("opencode/deepseek-v4.1-flash-free");
    }
    expect(preferredOpenCodeFallback(offered.slice(0, 3), "ollama/qwen3", "ollama/qwen3", "opencode/north-nano-code-free")).toBe("opencode/big-pickle");
    expect(preferredOpenCodeFallback(offered.slice(0, 2), "ollama/qwen3", "ollama/qwen3", "opencode/north-nano-code-free")).toBeNull();
    const priced = parseOpenCodeModelsOutput(["opencode/big-pickle", JSON.stringify({ cost: { input: 1, output: 2 } })].join("\n"))!;
    expect(preferredOpenCodeFallback(offered, "opencode/claude-sonnet-5-5", "", "opencode/big-pickle")).toBe("opencode/deepseek-v4.1-flash-free");
    expect(preferredOpenCodeFallback(offered, "opencode/claude-sonnet-5-5", "", "opencode/big-pickle", priced)).toBeNull();
  });

  it("keeps a free model the session is on while OpenCode still has it, though the session's list leaves it out", () => {
    const beam = "opencode-go/beam-contributor", offered = ["opencode/deepseek-v4.1-flash-free"];
    expect(preferredOpenCodeFallback(offered, beam, "", beam, catalog(beam, ...offered))).toBeNull();
    expect(preferredOpenCodeFallback(offered, beam, "", beam, catalog(...offered))).toBe(offered[0]);
  });

  it("keeps price metadata on the list that stands in when both probes fail", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-standin-prices-"));
    const modelsFile = join(scratch, "models");
    const costs = JSON.stringify({
      "opencode/big-pickle": { input: 0, output: 0 },
      "anthropic/claude-sonnet-5": { input: 3, output: 15 },
    });
    try {
      const env = {
        ...process.env, HOME: scratch, FAKE_ACP_MODELS_FILE: modelsFile, FAKE_ACP_MODEL_COSTS: costs,
      };
      writeFileSync(modelsFile, "anthropic/claude-sonnet-5,opencode/big-pickle");
      const priced = await discoverOpenCodeModels(env, FAKE_CLI);
      expect(priced.default).toBe("opencode/big-pickle");
      writeFileSync(modelsFile, "");
      const stoodIn = await discoverOpenCodeModels(env, FAKE_CLI);
      expect(stoodIn).not.toBe(priced);
      expect(preferredOpenCodeModel(
        ["anthropic/claude-sonnet-5", "opencode/big-pickle"],
        "anthropic/claude-sonnet-5",
        stoodIn,
      )).toBe("opencode/big-pickle");
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("builds the catalog from ACP and adds OpenCode 1's metadata", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle,opencode-go/minimax-m3",
      }, FAKE_CLI);
      expect(found.options.map((option) => option.id)).toEqual(["opencode/big-pickle", "opencode-go/minimax-m3"]);
      expect(found.options[0]).toMatchObject({ contextWindow: 200_000 });
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("reads OpenCode 1's metadata again when a first run in a new home loses the database race", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-race-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle",
        FAKE_ACP_VERBOSE_FAIL_ONCE: join(scratch, "failed-once"),
      }, FAKE_CLI);
      expect(existsSync(join(scratch, "failed-once"))).toBe(true);
      expect(found.options[0]).toMatchObject({ id: "opencode/big-pickle", contextWindow: 200_000 });
    } finally {
      await removeTempDir(scratch);
    }
  });

  it.each([false, true])("uses only ACP for confirmed OpenCode 2 discovery (refresh=%s)", async (refresh) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-v2-only-"));
    try {
      const launches = join(scratch, "launches");
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS_LIST: "v2", FAKE_ACP_VERSION: "opencode v2.6.7",
        FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_LAUNCH_COUNT_FILE: launches,
      }, FAKE_CLI, { refresh, settleMs: 1 });
      expect(found.options.map((option) => option.id)).toEqual(["opencode/big-pickle"]);
      expect(readFileSync(launches, "utf8").trim()).toBe("1");
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("still lists every model on OpenCode 2, where models --verbose fails", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-v2-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS_LIST: "v2",
        FAKE_ACP_MODELS: "opencode/claude-sonnet-5-5,opencode/longcat-2.5-preview-free",
      }, FAKE_CLI);
      expect(found.options.map((option) => option.id)).toEqual(["opencode/claude-sonnet-5-5", "opencode/longcat-2.5-preview-free"]);
      expect(found.default).toBe("opencode/longcat-2.5-preview-free");
    } finally {
      await removeTempDir(scratch);
    }
  });

  const efforts = (ids: string[]) => ({ currentValue: "default", options: ids.map((value) => ({ value, name: value === "xhigh" ? "Xhigh" : value })) });

  it("keeps the Go models a partial listing dropped while the Go login is still on file", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-go-hold-"));
    try {
      const goEnv = {
        ...process.env, HOME: scratch, XDG_DATA_HOME: scratch, FAKE_ACP_MODELS_FILE: join(scratch, "models"),
        OPENCODE_AUTH_CONTENT: JSON.stringify({ "opencode-go": { access: "tok", type: "oauth" } }),
        FAKE_ACP_MODEL_COSTS: JSON.stringify({
          "opencode/big-pickle": { input: 0, output: 0 },
          "anthropic/claude-sonnet-5": { input: 3, output: 15 },
        }),
      };
      writeFileSync(goEnv.FAKE_ACP_MODELS_FILE, "opencode/big-pickle,opencode-go/minimax-m3");
      const full = await discoverOpenCodeModels(goEnv, FAKE_CLI);
      expect(full.options.some((option) => option.id === "opencode-go/minimax-m3")).toBe(true);
      // OpenCode 2's shared service can answer before its catalog refetch has reached Go: the partial read keeps the
      // earlier Go models instead of hiding the provider.
      writeFileSync(goEnv.FAKE_ACP_MODELS_FILE, "opencode/big-pickle");
      const partial = await discoverOpenCodeModels({ ...goEnv }, FAKE_CLI);
      expect(partial.options.map((option) => option.id)).toEqual(["opencode/big-pickle", "opencode-go/minimax-m3"]);
      expect(preferredOpenCodeModel(
        ["anthropic/claude-sonnet-5", "opencode/big-pickle"],
        "anthropic/claude-sonnet-5",
        partial,
      )).toBe("opencode/big-pickle");
      // Saved for the next start as unconfirmed, so that start reads the catalog again.
      const cacheId = `opencode-go-hold-${process.pid}`;
      try {
        writeStartupModelCache(cacheId, partial);
        expect(readStartupModelCacheEntry(cacheId)?.checkedAt).toBe(0);
      } finally {
        rmSync(startupModelCachePath(cacheId)!, { force: true });
      }
      const other = await discoverOpenCodeModels({ ...goEnv, OPENCODE_AUTH_CONTENT: JSON.stringify({ "opencode-go": { key: "other" } }) }, FAKE_CLI);
      expect(other.options.map((option) => option.id)).toEqual(["opencode/big-pickle"]);
      const loggedOut = await discoverOpenCodeModels({ ...goEnv, OPENCODE_AUTH_CONTENT: "" }, FAKE_CLI);
      expect(loggedOut.options.map((option) => option.id)).toEqual(["opencode/big-pickle"]);
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("retains partial Go models only until the key in the same auth file rotates", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-go-rotation-"));
    try {
      const env = { ...process.env, HOME: scratch, XDG_DATA_HOME: scratch, OPENCODE_AUTH_CONTENT: "", FAKE_ACP_MODELS_FILE: join(scratch, "models") };
      const auth = join(scratch, "opencode", "auth.json");
      mkdirSync(dirname(auth));
      const login = (key: string) => {
        writeFileSync(auth, JSON.stringify({ "opencode-go": { type: "api", key } }));
        utimesSync(auth, 1000, 1000);
      };
      const read = async () => (await discoverOpenCodeModels(env, FAKE_CLI)).options.map((option) => option.id);
      login("fixture-a");
      writeFileSync(env.FAKE_ACP_MODELS_FILE, "opencode/big-pickle,opencode-go/minimax-m3");
      expect(await read()).toEqual(["opencode/big-pickle", "opencode-go/minimax-m3"]);
      writeFileSync(env.FAKE_ACP_MODELS_FILE, "opencode/big-pickle");
      expect(await read()).toEqual(["opencode/big-pickle", "opencode-go/minimax-m3"]);
      login("fixture-b");
      expect(await read()).toEqual(["opencode/big-pickle"]);
    } finally { await removeTempDir(scratch); }
  });

  it("offers each model's efforts on OpenCode 2, where only its ACP session names them", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-v2-efforts-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS_LIST: "v2",
        FAKE_ACP_MODELS: "opencode/big-pickle,github-copilot/gpt-5.3-codex,github-copilot/claude-sonnet-4.6,github-copilot/gemini-3.8-flash",
        FAKE_ACP_VARIANTS: JSON.stringify({
          "github-copilot/gpt-5.3-codex": efforts(["low", "medium", "high", "xhigh", "default"]),
          "github-copilot/claude-sonnet-4.6": efforts(["low", "medium", "high", "default"]),
        }),
      }, FAKE_CLI);
      const byId = new Map(found.options.map((option) => [option.id, option]));
      expect(byId.get("github-copilot/gpt-5.3-codex")?.variants).toEqual([
        { id: "low", label: "low" }, { id: "medium", label: "medium" }, { id: "high", label: "high" },
        { id: "xhigh", label: "Xhigh" }, { id: "default", label: "default" },
      ]);
      expect(byId.get("github-copilot/claude-sonnet-4.6")?.variants?.map((variant) => variant.id)).toEqual(["low", "medium", "high", "default"]);
      expect(byId.get("github-copilot/gemini-3.8-flash")).not.toHaveProperty("variants");
      expect(byId.get("opencode/big-pickle")).not.toHaveProperty("variants");
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("keeps the model list when OpenCode stops while its efforts are being read", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-v2-exit-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS_LIST: "v2",
        FAKE_ACP_MODELS: "opencode/big-pickle,github-copilot/gpt-5.3-codex,github-copilot/gemini-3.8-flash",
        FAKE_ACP_EXIT_ON_MODEL: "github-copilot/gpt-5.3-codex",
      }, FAKE_CLI);
      expect(found.options.map((option) => option.id)).toEqual([
        "opencode/big-pickle", "github-copilot/gpt-5.3-codex", "github-copilot/gemini-3.8-flash",
      ]);
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("keeps OpenCode 1's metadata beside the efforts its session names", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-v1-efforts-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle,github-copilot/gpt-5.3-codex",
        FAKE_ACP_VARIANTS: JSON.stringify({ "github-copilot/gpt-5.3-codex": efforts(["low", "high"]) }),
      }, FAKE_CLI);
      expect(found.options[1]).toEqual({
        id: "github-copilot/gpt-5.3-codex", label: expect.any(String), contextWindow: 200_000,
        variants: [{ id: "low", label: "low" }, { id: "high", label: "high" }],
      });
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("offers nothing rather than an invented id when OpenCode cannot answer", async () => {
    await expect(discoverOpenCodeModels({ ...process.env }, join(tmpdir(), "no-such-opencode-binary"))).resolves.toEqual({
      default: "", options: [],
    });
  });
});

describe("OpenCode effort survey", () => {
  const session = (ids: string[]) => ({ sessionId: "ses_probe", configOptions: [
    { id: "model", type: "select", currentValue: ids[0], options: ids.map((value) => ({ value, name: value })) },
  ] });
  const selected = (model: string, efforts?: string[]) => ({ configOptions: [
    { id: "model", type: "select", currentValue: model, options: [] },
    ...(efforts ? [{ id: "effort", category: "thought_level", type: "select", currentValue: "default",
      options: efforts.map((value) => ({ value, name: value.toUpperCase() })) }] : []),
  ] });

  it("selects one model at a time and records the efforts the session then names", async () => {
    let inFlight = 0;
    let most = 0;
    const requests: unknown[] = [];
    const found = await surveyOpenCodeEfforts(async (method, params) => {
      requests.push({ method, params });
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      const value = (params as { value: string }).value;
      return selected(value, value === "github-copilot/gpt-5.3-codex" ? ["low", "high", "default"] : undefined);
    }, session(["opencode/big-pickle", "github-copilot/gpt-5.3-codex"]));
    expect(most).toBe(1);
    expect(requests).toEqual([
      { method: "session/set_config_option", params: { sessionId: "ses_probe", configId: "model", value: "opencode/big-pickle" } },
      { method: "session/set_config_option", params: { sessionId: "ses_probe", configId: "model", value: "github-copilot/gpt-5.3-codex" } },
    ]);
    expect(found).toEqual(new Map([
      ["opencode/big-pickle", []],
      ["github-copilot/gpt-5.3-codex", [{ id: "low", label: "LOW" }, { id: "high", label: "HIGH" }, { id: "default", label: "DEFAULT" }]],
    ]));
  });

  it("leaves out a model the answer is not about, or that OpenCode refused", async () => {
    const found = await surveyOpenCodeEfforts(async (_method, params) => {
      const value = (params as { value: string }).value;
      if (value === "openrouter/gone") throw new Error("Invalid params: model not found");
      return selected(value === "github-copilot/claude-sonnet-4.6" ? "github-copilot/gpt-5.3-codex" : value, ["low"]);
    }, session(["openrouter/gone", "github-copilot/claude-sonnet-4.6", "github-copilot/gpt-5.3-codex"]));
    expect([...found.keys()]).toEqual(["github-copilot/gpt-5.3-codex"]);
  });

  it("stops at its time budget with what it has, even when OpenCode never answers", async () => {
    const asked: string[] = [];
    const started = Date.now();
    const found = await surveyOpenCodeEfforts(async (_method, params) => {
      const value = (params as { value: string }).value;
      asked.push(value);
      if (value === "opencode/stuck") return new Promise(() => {});
      return selected(value, ["high"]);
    }, session(["opencode/quick", "opencode/stuck", "opencode/never-asked"]), 200);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(asked).toEqual(["opencode/quick", "opencode/stuck"]);
    expect([...found.keys()]).toEqual(["opencode/quick"]);
  });

  it("asks nothing more once the budget is spent, however fast OpenCode answers", async () => {
    const blockFor = (ms: number) => {
      const until = Date.now() + ms;
      while (Date.now() < until);
    };
    const asked: string[] = [];
    const found = await surveyOpenCodeEfforts((_method, params) => {
      const value = (params as { value: string }).value;
      asked.push(value);
      if (value === "opencode/slow") blockFor(120);
      return Promise.resolve(selected(value, ["high"]));
    }, session(["opencode/slow", "opencode/next"]), 100);
    expect(asked).toEqual(["opencode/slow"]);
    expect([...found.keys()]).toEqual(["opencode/slow"]);
  });

  it("asks nothing without a session id", async () => {
    const request = vi.fn();
    expect(await surveyOpenCodeEfforts(request, { configOptions: session(["opencode/a"]).configOptions })).toEqual(new Map());
    expect(request).not.toHaveBeenCalled();
  });
});

describe("OpenCode turns without a sign-in gate", () => {
  const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
  afterEach(async () => {
    for (const entry of fixtures.splice(0)) {
      entry.recorder.stop();
      await entry.instance.dispose();
      await removeTempDir(entry.scratch);
    }
    resetOpenCodeModelCache();
  });
  const open = async (instanceId: string, environmentFor: (scratch: string) => Record<string, string>) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-gate-"));
    const environment = environmentFor(scratch);
    const driver = createOpenCodeDriver(async () => ({ default: "", options: [] }));
    const instance = await driver.create({
      instanceId, displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: join(scratch, "data"),
        FAKE_ACP_LAUNCH_COUNT_FILE: join(scratch, "launches"), ...environment,
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    const launches = () => Number(readFileSync(join(scratch, "launches"), "utf8"));
    const run = async (threadId: string, model?: string) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hello", ...(model ? { model } : {}) });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { done, events: recorder.events.filter((event) => event.turnId === turnId) };
    };
    return { scratch, run, launches };
  };

  it("runs an anonymous free-model turn even when `opencode models` answers nothing", async () => {
    const f = await open("opencode-anonymous", () => ({
      FAKE_ACP_MODELS_LIST: "v2", FAKE_ACP_MODELS: "opencode/longcat-2.5-preview-free",
    }));
    const { done, events } = await f.run("t-anonymous", "opencode/longcat-2.5-preview-free");
    expect(done).toMatchObject({ ok: true });
    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it("shows a fix-your-key card for a rejected key and keeps the process for the retry", async () => {
    const f = await open("opencode-bad-key", (scratch) => ({
      OPENCODE_API_KEY: "sk-bogus", FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_RPC_FAILURE_FILE: join(scratch, "failure.json"),
    }));
    // recorded from opencode 1.18.27 with a bogus OPENCODE_API_KEY
    writeFileSync(join(f.scratch, "failure.json"), JSON.stringify({
      code: -32603, message: "Internal error: Invalid API key.", data: { service: "session", errorName: "APIError" },
    }));
    for (const attempt of [1, 2]) {
      const { done, events } = await f.run("t-bad-key", "opencode/big-pickle");
      expect(done, `attempt ${attempt}`).toMatchObject({ ok: false, stopReason: "auth_required" });
      const error = events.find((event) => event.type === "runtime.error");
      expect(error).toMatchObject({ setup: true, message: expect.stringContaining("Settings → AI → Providers") });
      expect(error).not.toMatchObject({ message: expect.stringContaining("Internal error") });
    }
    expect(f.launches()).toBe(1);
  });

  it("names a rate limit OpenCode logged for this turn's main request while the turn stays quiet", async () => {
    vi.spyOn(quietStatus, "sampleProcessTree").mockResolvedValue({ cpuMs: 0, connections: 1 });
    vi.stubEnv("OMB_ACP_QUIET_NOTICE_MS", "300");
    vi.stubEnv("OMB_ACP_QUIET_TICK_MS", "50");
    // The row format of a real opencode log, with a synthetic run and model.
    const row = (session: string, small: boolean, error: string) =>
      `timestamp=2026-10-01T00:00:03.000Z level=ERROR run=fixture_run message="stream error" providerID=opencode modelID=mimo-v2.6-flash-free session.id=${session} small=${small} agent=build mode=primary error.error="${error}"`;
    const f = await open("opencode-rate-limit", () => ({
      FAKE_ACP_MODE: "quiet-then-answer", FAKE_ACP_QUIET_MS: "1200", FAKE_ACP_MODELS: "opencode/big-pickle",
      FAKE_ACP_OPENCODE_LOG: JSON.stringify([
        row("ses_someone_else", false, "AI_APICallError: Insufficient balance."),
        row("{session}", true, "AI_APICallError: The title model is busy."),
        row("{session}", false, "AI_APICallError: Rate limit exceeded. Please try again later."),
      ]),
    }));
    try {
      const { done, events } = await f.run("t-rate-limit", "opencode/big-pickle");
      expect(done).toMatchObject({ ok: true });
      const notices = events.flatMap((event) => event.type === "runtime.notice" ? [event.message] : []);
      expect(notices).toContainEqual(expect.stringContaining("Rate limit exceeded. Please try again later."));
      expect(notices.join("\n")).not.toMatch(/Insufficient balance|title model/);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  // OpenCode 1.18.27 against a provider at its limit (a 429 naming GoUsageLimitError, retry-after 5 h): one "stream
  // error" row in its log, then nothing over ACP while it sleeps the whole retry-after, uncapped, five times over.
  it("ends a turn that waits out a usage limit as that limit, so another AI can carry on", async () => {
    vi.spyOn(quietStatus, "sampleProcessTree").mockResolvedValue({ cpuMs: 0, connections: 0 });
    vi.stubEnv("OMB_ACP_QUIET_NOTICE_MS", "300");
    vi.stubEnv("OMB_ACP_QUIET_TICK_MS", "50");
    vi.stubEnv("OMB_ACP_LIMIT_QUIET_MS", "400");
    const row = `timestamp=2026-10-28T22:11:15.919Z level=ERROR run=fixture_run message="stream error" providerID=opencode-go modelID=kimi-k3 session.id={session} small=false agent=build mode=primary error.error="AI_APICallError: Usage limit reached"`;
    const f = await open("opencode-go-limit", () => ({
      FAKE_ACP_MODE: "quiet-then-answer", FAKE_ACP_QUIET_MS: "30000", FAKE_ACP_MODELS: "opencode/big-pickle",
      FAKE_ACP_OPENCODE_LOG: JSON.stringify([row]),
    }));
    try {
      const { done, events } = await f.run("t-go-limit", "opencode/big-pickle");
      expect(done).toMatchObject({ ok: false, stopReason: "quota" });
      // The failed call's log row names opencode-go/kimi-k3, so the hold is that provider's, not the account's.
      expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ limit: "model", message: expect.stringMatching(/usage limit/i) });
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  // Recorded from opencode 1.18.27 with a `-free` model on an account that still has Go allowance: the refusal is Zen's
  // free-tier limit, so it holds that model alone and the account stays usable on a Go model.
  it("holds only the free model a Go account's free allowance limited, not the account", async () => {
    vi.spyOn(quietStatus, "sampleProcessTree").mockResolvedValue({ cpuMs: 0, connections: 0 });
    vi.stubEnv("OMB_ACP_QUIET_NOTICE_MS", "300");
    vi.stubEnv("OMB_ACP_QUIET_TICK_MS", "50");
    vi.stubEnv("OMB_ACP_LIMIT_QUIET_MS", "400");
    const row = `timestamp=2026-11-07T10:13:43.366Z level=ERROR run=fixture_run message="stream error" providerID=opencode modelID=deepseek-v4.1-flash-free session.id={session} small=false agent=build mode=primary error.error="AI_APICallError: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go"`;
    const f = await open("opencode-go-free-limit", () => ({
      FAKE_ACP_MODE: "quiet-then-answer", FAKE_ACP_QUIET_MS: "30000", FAKE_ACP_MODELS: "opencode/deepseek-v4.1-flash-free",
      FAKE_ACP_OPENCODE_LOG: JSON.stringify([row]),
    }));
    try {
      const { done, events } = await f.run("t-go-free-limit", "opencode/deepseek-v4.1-flash-free");
      expect(done).toMatchObject({ ok: false, stopReason: "quota" });
      expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ limit: "model", message: expect.stringMatching(/usage limit/i) });
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it("marks OpenCode's own usage-limit refusal as its provider's models, so another AI can carry on", async () => {
    const f = await open("opencode-gave-up", (scratch) => ({ FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_RPC_FAILURE_FILE: join(scratch, "failure.json") }));
    writeFileSync(join(f.scratch, "failure.json"), JSON.stringify({
      code: -32603, message: "Internal error: Monthly usage limit reached for this key", data: { service: "session", errorName: "APIError" },
    }));
    const { done, events } = await f.run("t-gave-up", "opencode/big-pickle");
    expect(done).toMatchObject({ ok: false });
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ limit: "model", limitModels: ["opencode/big-pickle"] });
  });

  it("stops an engine with no open request, no CPU use and nothing logged after a few minutes, not the full silence guard", async () => {
    vi.spyOn(quietStatus, "sampleProcessTree").mockResolvedValue({ cpuMs: 0, connections: 0 });
    vi.stubEnv("OMB_ACP_QUIET_NOTICE_MS", "200");
    vi.stubEnv("OMB_ACP_QUIET_TICK_MS", "50");
    vi.stubEnv("OMB_ACP_NO_SIGNS_STOP_MS", "500");
    const f = await open("opencode-lifeless", () => ({ FAKE_ACP_MODE: "quiet-then-answer", FAKE_ACP_QUIET_MS: "30000", FAKE_ACP_MODELS: "opencode/big-pickle" }));
    try {
      const { done, events } = await f.run("t-lifeless", "opencode/big-pickle");
      expect(done).toMatchObject({ ok: false });
      expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ stalled: true, message: expect.stringContaining("no open request to its model and no CPU use") });
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });
});

// Measured on opencode 1.18.27: a pooled `opencode acp` kept its old model list after `opencode auth login`.
describe("OpenCode after a login added since its process started", () => {
  const added = "openrouter/openai/gpt-4o-mini";
  const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
  afterEach(async () => {
    for (const entry of fixtures.splice(0)) {
      entry.recorder.stop();
      await entry.instance.dispose();
      await removeTempDir(entry.scratch);
    }
    resetOpenCodeModelCache();
  });
  const open = async ({ held = false } = {}) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-login-"));
    const modelsFile = join(scratch, "models"), gate = join(scratch, "gate");
    writeFileSync(modelsFile, "opencode/big-pickle");
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle", added));
    const instance = await driver.create({
      instanceId: "opencode-login", displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: join(scratch, "data"),
        FAKE_ACP_MODELS_FILE: modelsFile, FAKE_ACP_LAUNCH_COUNT_FILE: join(scratch, "launches"),
        FAKE_ACP_RPC_APPEND_FILE: join(scratch, "rpc.jsonl"),
        ...(held ? { FAKE_ACP_MODE: "echo-gated", FAKE_ACP_GATE_FILE: gate } : {}),
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    // Each conversation has a folder of its own: only then does another one join a process that already runs.
    const run = async (model: string, threadId = "t-login") => {
      const cwd = join(scratch, "conversations", threadId);
      mkdirSync(cwd, { recursive: true });
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hello", model, cwd });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { done, events: recorder.events.filter((event) => event.turnId === turnId) };
    };
    const launches = () => Number(readFileSync(join(scratch, "launches"), "utf8"));
    const prompts = () => readFileSync(join(scratch, "rpc.jsonl"), "utf8").trim().split("\n")
      .filter((line) => (JSON.parse(line) as { method: string }).method === "session/prompt").length;
    const login = () => {
      writeFileSync(modelsFile, `opencode/big-pickle,${added}`);
      mkdirSync(join(scratch, "data", "opencode"), { recursive: true });
      writeFileSync(join(scratch, "data", "opencode", "auth.json"), JSON.stringify({ openrouter: { type: "api", key: "sk-or-fixture" } }));
    };
    return { run, launches, prompts, login, modelsFile, release: () => writeFileSync(gate, "") };
  };

  it("starts a fresh process once OpenCode's logins change, and runs the new model", async () => {
    const f = await open();
    expect((await f.run("opencode/big-pickle")).done).toMatchObject({ ok: true });
    f.login();
    const { done, events } = await f.run(added);
    expect(done).toMatchObject({ ok: true });
    expect(events.some((event) => event.type === "runtime.notice")).toBe(false);
    expect(events.find((event) => event.type === "session.started")).toMatchObject({ model: added });
    expect(f.launches()).toBe(2);
  });

  it.each([
    ["in the same conversation", "t-login"],
    ["in a new conversation, which joins the process that already runs", "t-new"],
  ])("runs a model the catalog lists on a fresh process when the running one lacks it, %s", async (_where, threadId) => {
    const f = await open();
    expect((await f.run("opencode/big-pickle")).done).toMatchObject({ ok: true });
    writeFileSync(f.modelsFile, `opencode/big-pickle,${added}`);
    const { done, events } = await f.run(added, threadId);
    expect(done).toMatchObject({ ok: true });
    expect(events.filter((event) => event.type === "runtime.notice" || event.type === "runtime.error")).toEqual([]);
    expect(events.filter((event) => event.type === "session.started").at(-1)).toMatchObject({ model: added });
    expect(f.prompts()).toBe(2);
    expect(f.launches()).toBe(2);
  });

  it("leaves the old process to the conversations that run in it", async () => {
    const f = await open({ held: true });
    const first = f.run("opencode/big-pickle");
    await expect.poll(f.prompts, { timeout: 15_000 }).toBe(1);
    writeFileSync(f.modelsFile, `opencode/big-pickle,${added}`);
    const second = f.run(added, "t-new");
    await expect.poll(f.prompts, { timeout: 15_000 }).toBe(2);
    f.release();
    for (const { done } of await Promise.all([first, second])) expect(done).toMatchObject({ ok: true });
    expect((await f.run("opencode/big-pickle")).done).toMatchObject({ ok: true });
    expect(f.launches()).toBe(2);
  });

  it("starts one fresh process, then says so, when that one lacks the model too", async () => {
    const f = await open();
    expect((await f.run("opencode/big-pickle")).done).toMatchObject({ ok: true });
    const { done, events } = await f.run(added);
    expect(done).toMatchObject({ ok: false });
    expect(events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({
      message: `OpenCode can't use the model ${added} here, so choose another model for this bot.`, unsent: true,
    })]);
    expect(f.prompts()).toBe(1);
    expect(f.launches()).toBe(2);
  });
});

// Recorded from opencode 2.4.5: session/load names the model the session ran on though its list, read with another login,
// lacks it; a set of a model it lacks answers -32602; a prompt on one it can't run answers -32603 provider.no-route.
describe("OpenCode when a session's list lacks the bot's model", () => {
  const PAID = "opencode/claude-sonnet-5-5", FREE = "opencode/deepseek-v4.1-flash-free", GO = "opencode-go/deepseek-v4.1-flash", GONE = "opencode/north-nano-code-free";
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    resetOpenCodeModelCache();
  });

  /** One turn of a bot set to `wanted`; `on`: the model its session is on, a loaded one with `loaded`. */
  const turn = async ({ wanted, app, session, on, loaded = false, refused }: { wanted: string; app: string[]; session: string[]; on: string; loaded?: boolean; refused?: unknown }) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-unlisted-")), refusal = join(scratch, "refusal.json"), rpc = join(scratch, "rpc.jsonl"), dump = join(scratch, "dump");
    if (refused) writeFileSync(refusal, JSON.stringify(refused));
    const instance = await createOpenCodeDriver(async () => ({ ...catalog(...app), default: app.find((id) => id.endsWith("-free")) ?? app[0]! })).create({
      instanceId: "opencode-unlisted", displayName: "OpenCode", enabled: true, config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "fixture-key",
        FAKE_ACP_MODELS: session.join(","), [loaded ? "FAKE_ACP_LOADED_MODEL" : "AGY_ACP_DEFAULT_MODEL"]: on,
        FAKE_ACP_RPC_APPEND_FILE: rpc, FAKE_ACP_DUMP: dump, ...(refused ? { FAKE_ACP_RPC_FAILURE_FILE: refusal } : {}),
      },
    });
    const recorder = recordEvents(instance.adapter);
    cleanups.push(async () => { recorder.stop(); await instance.dispose(); await removeTempDir(scratch); });
    await instance.startupModelRefresh;
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-unlisted", text: "hello", model: wanted, ...(loaded ? { resumeCursor: "fake-acp-session" } : {}) });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const said = recorder.events.flatMap((event) => event.type === "runtime.notice" || event.type === "runtime.error" ? [{ type: event.type, message: event.message, text: event.text }] : []);
    const prompted = readFileSync(rpc, "utf8").trim().split("\n").some((line) => (JSON.parse(line) as { method: string }).method === "session/prompt");
    const set = existsSync(`${dump}.config.json`) ? (JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) as Array<{ params: { value: string } }>).map(({ params }) => params.value) : [];
    return { ok: (done as { ok: boolean }).ok, ran: recorder.events.find((event) => event.type === "session.started")?.model, said, prompted, set };
  };
  const cannotUse = (model: string) => [{
    type: "runtime.error", message: `OpenCode can't use the model ${model} here, so choose another model for this bot.`,
    text: { key: "chat.notice.modelNoRoute", params: { provider: "OpenCode", model } },
  }];

  it("goes on with the model a loaded session is on", async () => {
    expect(await turn({ wanted: GO, app: [GO, PAID, FREE], session: [PAID, FREE], on: GO, loaded: true }))
      .toEqual({ ok: true, ran: GO, said: [], prompted: true, set: [] });
  });

  it("says that OpenCode can't use that model when the prompt is refused", async () => {
    const refused = { code: -32603, message: `Internal error: Model unavailable: ${GO}`, data: { service: "session", errorName: "provider.no-route" } };
    expect(await turn({ wanted: GO, app: [PAID, FREE], session: [PAID, FREE], on: GO, loaded: true, refused }))
      .toEqual({ ok: false, ran: GO, said: cannotUse(GO), prompted: true, set: [] });
  });

  it.each([
    ["the app's list still has it", [GO, PAID, FREE], [PAID, FREE]],
    ["only another paid model is left", [PAID], [PAID]],
    ["only free models are left", [FREE], [FREE]],
  ])("sends nothing to another model in the place of a paid one, and says which to change: %s", async (_when, app, session) => {
    expect(await turn({ wanted: GO, app, session, on: session[0]! }))
      .toEqual({ ok: false, ran: session[0], said: cannotUse(GO), prompted: false, set: [] });
  });

  it.each([
    ["new", { on: PAID }],
    ["loaded", { on: GONE, loaded: true }],
  ])("moves a bot from a free model that is gone to another free one, with a notice, in a %s session", async (_which, at) => {
    expect(await turn({ wanted: GONE, app: [PAID, FREE], session: [PAID, FREE], ...at })).toEqual({
      ok: true, ran: FREE, prompted: true, set: [FREE],
      said: [{ type: "runtime.notice", message: expect.stringContaining(`no longer offers ${GONE}, so this conversation uses ${FREE}`), text: expect.objectContaining({ key: "chat.notice.acpModelFallback" }) }],
    });
  });
});

describe("OpenCode catalog probes", () => {
  afterEach(() => resetOpenCodeModelCache());

  const rpcLines = (file: string) => readFileSync(file, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { method: string; sessionId?: string; cwd?: string });

  it("deletes only sessions a probe opened: its own, and those an earlier probe left behind", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-probe-delete-"));
    let ledger = "";
    try {
      const discover = async (rpc: string) => {
        resetOpenCodeModelCache();
        await discoverOpenCodeModels({
          ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle",
          FAKE_ACP_SESSION_DELETE: "1", FAKE_ACP_RPC_APPEND_FILE: rpc,
        }, FAKE_CLI);
        const lines = rpcLines(rpc);
        ledger = join(lines.find((entry) => entry.method === "session/new")!.cwd!, ".openmaus-probe-sessions.json");
        return lines.filter((entry) => entry.method === "session/delete").map((entry) => entry.sessionId).sort();
      };
      expect(await discover(join(scratch, "first.jsonl"))).toEqual(["fake-acp-session"]);
      expect(JSON.parse(readFileSync(ledger, "utf8"))).toEqual({});

      const stillOpening = Date.now();
      writeFileSync(ledger, JSON.stringify({ ses_left_behind: Date.now() - 10 * 60_000, ses_other_probe: stillOpening }));
      expect(await discover(join(scratch, "second.jsonl"))).toEqual(["fake-acp-session", "ses_left_behind"]);
      expect(JSON.parse(readFileSync(ledger, "utf8"))).toEqual({ ses_other_probe: stillOpening });
    } finally {
      if (ledger) writeFileSync(ledger, "{}");
      await removeTempDir(scratch);
    }
  });

  it("deletes a session whose probe OpenCode died under, once a later probe finds it stale", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-probe-crashed-"));
    let ledger = "";
    try {
      const environment = { ...process.env, HOME: scratch, FAKE_ACP_SESSION_DELETE: "1" };
      const crashed = join(scratch, "crashed.jsonl");
      await discoverOpenCodeModels({
        ...environment, FAKE_ACP_MODELS: "opencode/big-pickle,opencode-go/minimax-m3", FAKE_ACP_SESSION_ID: "ses_crashed",
        FAKE_ACP_EXIT_ON_MODEL: "opencode-go/minimax-m3", FAKE_ACP_RPC_APPEND_FILE: crashed,
      }, FAKE_CLI);
      const lines = rpcLines(crashed);
      expect(lines.some((entry) => entry.method === "session/delete")).toBe(false);
      ledger = join(lines.find((entry) => entry.method === "session/new")!.cwd!, ".openmaus-probe-sessions.json");
      expect(Object.keys(JSON.parse(readFileSync(ledger, "utf8")))).toEqual(["ses_crashed"]);

      writeFileSync(ledger, JSON.stringify({ ses_crashed: Date.now() - 10 * 60_000 }));
      resetOpenCodeModelCache();
      const next = join(scratch, "next.jsonl");
      await discoverOpenCodeModels({
        ...environment, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_SESSION_ID: "ses_next", FAKE_ACP_RPC_APPEND_FILE: next,
      }, FAKE_CLI);
      expect(rpcLines(next).filter((entry) => entry.method === "session/delete").map((entry) => entry.sessionId).sort())
        .toEqual(["ses_crashed", "ses_next"]);
      expect(JSON.parse(readFileSync(ledger, "utf8"))).toEqual({});
    } finally {
      if (ledger) writeFileSync(ledger, "{}");
      await removeTempDir(scratch);
    }
  });

  it("neither deletes nor records sessions when OpenCode cannot delete them", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-probe-no-delete-"));
    try {
      const rpc = join(scratch, "rpc.jsonl");
      await discoverOpenCodeModels({ ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_RPC_APPEND_FILE: rpc }, FAKE_CLI);
      const lines = rpcLines(rpc);
      expect(lines.some((entry) => entry.method === "session/delete")).toBe(false);
      const ledger = join(lines.find((entry) => entry.method === "session/new")!.cwd!, ".openmaus-probe-sessions.json");
      expect(existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")) : {}).toEqual({});
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("runs in a folder that is its own git project", async () => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
    } catch {
      return;
    }
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-probe-folder-"));
    try {
      const rpc = join(scratch, "rpc.jsonl");
      await discoverOpenCodeModels({ ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_RPC_APPEND_FILE: rpc }, FAKE_CLI);
      const folder = (readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; cwd: string })
        .find((entry) => entry.method === "session/new"))!.cwd;
      const root = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd: folder, encoding: "utf8" }).trim();
      expect(root).toMatch(/^[0-9a-f]{40,64}$/u);
      // .native on both sides: git prints Windows' long path, the temp folder may arrive as its 8.3 short name.
      expect(realpathSync.native(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: folder, encoding: "utf8" }).trim()))
        .toBe(realpathSync.native(folder));
      resetOpenCodeModelCache();
      await discoverOpenCodeModels({ ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle" }, FAKE_CLI);
      expect(execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd: folder, encoding: "utf8" }).trim()).toBe(root);
    } finally {
      await removeTempDir(scratch);
    }
  });
});

describe("OpenCode access to folders OpenMaus owns", () => {
  it("names the attachments folder and only this bot's shared folder", () => {
    expect(openCodeOwnedDirectories("bot-7")).toEqual([ATTACHMENTS_DIR, workspaceDir("bot-7")]);
    expect(openCodeOwnedDirectories("..")).toEqual([ATTACHMENTS_DIR]);
    expect(openCodeOwnedDirectories("../other")).toEqual([ATTACHMENTS_DIR]);
    expect(openCodeOwnedDirectories()).toEqual([ATTACHMENTS_DIR]);
  });

  it.each([
    ["a conversation's own folder", join(TASK_WORKSPACES_DIR, "bot-7", "thread-1")],
    ["the bot's shared folder (a room's)", workspaceDir("bot-7")],
    ["a folder inside the shared one", join(workspaceDir("bot-7"), "memory")],
    ["the attachments folder", ATTACHMENTS_DIR],
    ["OpenMaus's data folder", dirname(ATTACHMENTS_DIR)],
    ["a project folder", join(tmpdir(), "project")],
  ])("never allows the working folder or a folder above it: %s", (_label, cwd) => {
    const inside = (path: string, folder: string) => {
      const rest = relative(folder, path);
      return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
    };
    const allowed = openCodeOwnedDirectories("bot-7", cwd);
    for (const directory of allowed) expect(inside(cwd, directory), directory).toBe(false);
    expect(allowed).not.toContain(join(TASK_WORKSPACES_DIR, "bot-7"));
  });

  it("switches off project config only in OpenMaus's own working folders", () => {
    expect(openMausOwnsWorkingFolder(join(TASK_WORKSPACES_DIR, "bot-7", "thread-1"))).toBe(true);
    expect(openMausOwnsWorkingFolder(workspaceDir("bot-7"))).toBe(true);
    expect(openMausOwnsWorkingFolder(TASK_WORKSPACES_DIR)).toBe(false);
    expect(openMausOwnsWorkingFolder(join(tmpdir(), "project"))).toBe(false);
    expect(openMausOwnsWorkingFolder(`${TASK_WORKSPACES_DIR}-elsewhere`)).toBe(false);
  });

  it("keeps the person's single folder rule ahead of OpenMaus's folders", () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-folder-rule-"));
    try {
      const configDir = join(scratch, "config", "opencode");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, "opencode.jsonc"), [
        "{",
        "  // the person's own rule",
        '  "permission": { "external_directory": "deny", /* no folders */ "bash": "ask", },',
        "}",
      ].join("\n"));
      const env = { HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config") };
      const project = join(scratch, "project", "src");
      mkdirSync(project, { recursive: true });
      expect(configuredOpenCodeFolderAction(env, project, true)).toBe("deny");
      writeFileSync(join(scratch, "project", "opencode.json"), JSON.stringify({ permission: { external_directory: { "/srv/*": "allow" } } }));
      expect(configuredOpenCodeFolderAction(env, project, true)).toBeUndefined();
      expect(configuredOpenCodeFolderAction(env, project, false)).toBe("deny");
      expect(configuredOpenCodeFolderAction({ ...env, OPENCODE_CONFIG_CONTENT: '{"permission":{"external_directory":"ask"}}' }, project, false)).toBe("ask");
    } finally {
      void removeTempDir(scratch);
    }
  });

  it("carries the person's deny into a turn's folder policy", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-deny-"));
    const dump = join(scratch, "env.json");
    mkdirSync(join(scratch, "opencode"), { recursive: true });
    writeFileSync(join(scratch, "opencode", "opencode.json"), JSON.stringify({ permission: { external_directory: "deny" } }));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-deny", displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: { HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    const cwd = join(TASK_WORKSPACES_DIR, "bot-7", "thread-deny");
    mkdirSync(cwd, { recursive: true });
    try {
      await instance.adapter.sendTurn({ threadId: "t-deny", botId: "bot-7", text: "hi", model: "opencode/big-pickle", approvalMode: "ask", cwd });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const env = (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env;
      expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(Object.entries(JSON.parse(env.OPENCODE_PERMISSION).external_directory)).toEqual([
        ["*", "deny"],
        ...openCodeOwnedDirectories("bot-7", cwd).flatMap((directory) => [[directory, "allow"], [join(directory, "*"), "allow"]]),
      ]);
    } finally {
      recorder.stop();
      await instance.dispose();
      await removeTempDir(cwd);
      await removeTempDir(scratch);
    }
  });

  it.each([["ask", false], ["full", true]] as const)("sets OpenCode's folder policy for %s turns", async (approvalMode, full) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-permission-"));
    const dump = join(scratch, "env.json");
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: `opencode-permission-${approvalMode}`, displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch,
        FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump,
        OPENCODE_PERMISSION: JSON.stringify({ bash: "ask", external_directory: { "/srv/shared/*": "deny" } }),
      },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-permission", botId: "bot-7", text: "read the attachment", model: "opencode/big-pickle", approvalMode });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const policy = JSON.parse((JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_PERMISSION);
      if (full) {
        expect(policy).toMatchObject({ "*": "allow", external_directory: "allow" });
        return;
      }
      expect(JSON.parse(readFileSync(dump, "utf8")).env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
      expect(policy.bash).toBe("ask");
      expect(Object.entries(policy.external_directory)).toEqual([
        ["/srv/shared/*", "deny"],
        ...openCodeOwnedDirectories("bot-7").flatMap((directory) => [[directory, "allow"], [join(directory, "*"), "allow"]]),
      ]);
    } finally {
      recorder.stop();
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });
});

describe("OpenCode session variants", () => {
  const model = "opencode/reasoner";
  const secondModel = "opencode/other";
  const plainModel = "opencode/plain";
  const variantConfig = (ids: string[], currentValue = ids[0], id = "effort") => ({
    id, currentValue, options: ids.map((value) => ({ value, name: value })),
  });
  const sessionOptions = (ids: string[], currentValue = ids[0]) => [
    { id: "model", type: "select", currentValue: model, options: [{ value: model, name: model }] },
    { ...variantConfig(ids, currentValue), type: "select", category: "thought_level" },
  ];
  const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
  const fixture = async (variants: Record<string, unknown>, environment: Record<string, string> = {}) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-variants-"));
    const dump = join(scratch, "rpc");
    const driver = createOpenCodeDriver(async () => catalog(model, secondModel, plainModel));
    const instance = await driver.create({
      instanceId: "opencode-variant-test", displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch,
        OPENCODE_API_KEY: "fixture-key", FAKE_ACP_MODELS: [model, secondModel, plainModel].join(","),
        FAKE_ACP_VARIANTS: JSON.stringify(variants), FAKE_ACP_DUMP: dump,
        FAKE_ACP_RPC_DUMP: `${dump}.methods.json`, ...environment,
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    const run = async (input: Partial<SendTurnInput> = {}) => {
      promptsBefore = promptCount();
      pidBefore = dumpPid();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "variant-thread", text: "fixture", model, ...input });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { done, events: recorder.events.filter((event) => event.turnId === turnId) };
    };
    const calls = (): Array<{ params: { sessionId: string; configId: string; value: string } }> => (
      existsSync(`${dump}.config.json`) ? JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) : []
    );
    // The fake's methods file accumulates for the whole pooled process, so this is a count delta.
    const promptCount = () =>
      (existsSync(`${dump}.methods.json`) ? JSON.parse(readFileSync(`${dump}.methods.json`, "utf8")) as string[] : [])
        .filter((method) => method === "session/prompt").length;
    const dumpPid = () => (existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")).pid as number | undefined : undefined);
    let promptsBefore = 0;
    let pidBefore: number | undefined;
    const prompted = () => dumpPid() === pidBefore ? promptCount() > promptsBefore : promptCount() > 0;
    return { instance, recorder, run, calls, prompted, dump };
  };
  afterEach(async () => {
    for (const entry of fixtures.splice(0)) {
      entry.recorder.stop();
      await entry.instance.dispose();
      await removeTempDir(entry.scratch);
    }
  });

  it("omission observes the agent default without sending an effort setter", async () => {
    const f = await fixture({ [model]: variantConfig(["none", "minimal", "high"]) });
    const { done, events } = await f.run();
    expect(done).toMatchObject({ ok: true });
    expect(f.calls()).toEqual([]);
    expect(f.instance.adapter.capabilities.modelVariants).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({
      type: "session.model-variants", model, variants: { options: [
        { id: "none", label: "none" }, { id: "minimal", label: "minimal" }, { id: "high", label: "high" },
      ], currentValue: "none" },
    }));
  });

  it.each(["minimal", "none", "default", "custom/Deep_mode"])("applies advertised opaque variant %s", async (variant) => {
    const f = await fixture({ [model]: variantConfig(["low", variant], "low", "thinking-depth") });
    expect((await f.run({ variant })).done).toMatchObject({ ok: true });
    expect(f.calls()).toEqual([{ method: "session/set_config_option", params: {
      sessionId: "fake-acp-session", configId: "thinking-depth", value: variant,
    } }]);
    expect(JSON.parse(readFileSync(`${f.dump}.selection.json`, "utf8"))).toMatchObject({ variant });
  });

  it.each(["none", "default"])("rejects unadvertised %s before any prompt", async (variant) => {
    const f = await fixture({ [model]: variantConfig(["minimal", "low", "high"]) });
    expect((await f.run({ variant })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
    expect(f.calls()).toEqual([]);
  });

  it("allows a model without configurable reasoning, but rejects an explicit variant", async () => {
    const f = await fixture({});
    const first = await f.run();
    expect(first.done).toMatchObject({ ok: true });
    expect(first.events).toContainEqual(expect.objectContaining({ type: "session.model-variants", variants: { options: [] } }));
    expect((await f.run({ variant: "high" })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
  });

  it("uses model-dependent grouped options returned by the model switch", async () => {
    const f = await fixture({
      [model]: variantConfig(["none", "low"]),
      [secondModel]: { id: "depth", currentValue: "minimal", options: [{ group: "Quality", options: [
        { value: "minimal", name: "Minimal" }, { value: "custom-deep", name: "Deep" },
      ] }] },
    });
    const { done, events } = await f.run({ model: secondModel, variant: "custom-deep" });
    expect(done).toMatchObject({ ok: true });
    expect(f.calls().map((entry) => entry.params)).toEqual([
      { sessionId: "fake-acp-session", configId: "model", value: secondModel },
      { sessionId: "fake-acp-session", configId: "depth", value: "custom-deep" },
    ]);
    expect(events.filter((event) => event.type === "session.model-variants").at(-1)).toMatchObject({
      model: secondModel, variants: { options: [{ id: "minimal", label: "Minimal" }, { id: "custom-deep", label: "Deep" }], currentValue: "custom-deep" },
    });
    expect((await f.run({ model: secondModel, variant: "none" })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
  });

  it("reapplies an explicit choice on resume and targets only its native session", async () => {
    const f = await fixture({ [model]: variantConfig(["low", "high"]) });
    expect((await f.run({ variant: "high" })).done).toMatchObject({ ok: true });
    const before = f.calls().length;
    const folder = join(dirname(f.dump), "resumed-thread");
    mkdirSync(folder);
    const { done, events } = await f.run({ threadId: "resumed-thread", cwd: folder, resumeCursor: "native-resumed", variant: "high" });
    expect(done).toMatchObject({ ok: true, threadId: "resumed-thread" });
    expect(f.calls().slice(before).map((entry) => entry.params)).toEqual([{ sessionId: "native-resumed", configId: "effort", value: "high" }]);
    expect(events.filter((event) => event.type === "session.model-variants").every((event) => event.threadId === "resumed-thread")).toBe(true);
  });

  it("sends a new effort to the same conversation's session on its next turn", async () => {
    const f = await fixture({ [model]: variantConfig(["low", "high", "default"], "default") });
    for (const variant of ["high", "low", "default"]) {
      expect((await f.run({ variant })).done).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(`${f.dump}.selection.json`, "utf8"))).toMatchObject({ sessionId: "fake-acp-session", variant });
    }
    const unchanged = await f.run({ variant: "default" });
    expect(unchanged.done).toMatchObject({ ok: true });
    expect(unchanged.events.filter((event) => event.type === "session.model-variants")).toMatchObject([
      { model, variants: { currentValue: "default" } },
    ]);
    expect(f.calls().map((entry) => entry.params)).toEqual(["high", "low", "default"].map((value) => (
      { sessionId: "fake-acp-session", configId: "effort", value }
    )));
  });

  it.each(["FAKE_ACP_VARIANT_STICKS", "FAKE_ACP_EMPTY_VARIANT_ACK"])("requires confirmation when %s", async (flag) => {
    const f = await fixture({ [model]: variantConfig(["low", "high"]) }, { [flag]: "1" });
    const { done, events } = await f.run({ variant: "high" });
    expect(done).toMatchObject({ ok: false });
    expect(events.some((event) => event.type === "session.model-variants" && event.variants.currentValue === "high")).toBe(false);
    expect(f.prompted()).toBe(false);
  });

  it("keeps simultaneous conversations and their selected variants separate", async () => {
    const f = await fixture({ [model]: variantConfig(["low", "high"]) });
    const results = await Promise.all([
      f.run({ threadId: "conversation-a", resumeCursor: "native-a", variant: "high" }),
      f.run({ threadId: "conversation-b", resumeCursor: "native-b", variant: "low" }),
    ]);
    for (const [index, result] of results.entries()) {
      const threadId = index === 0 ? "conversation-a" : "conversation-b";
      expect(result.done).toMatchObject({ ok: true, threadId });
      expect(result.events.every((event) => event.threadId === threadId)).toBe(true);
      expect(result.events.filter((event) => event.type === "session.model-variants").at(-1)).toMatchObject({
        threadId, variants: { currentValue: index === 0 ? "high" : "low" },
      });
      expect(result.events.find((event) => event.type === "session.started")).toMatchObject({
        sessionId: index === 0 ? "native-a" : "native-b",
      });
    }
  });

  it("consumes preprompt config updates but ignores other sessions and replay", async () => {
    const updates = [
      { after: "session/new", configOptions: sessionOptions(["low", "high"], "high") },
      { after: "session/new", sessionId: "another-session", configOptions: sessionOptions(["foreign"]) },
      { after: "session/new", replay: true, configOptions: sessionOptions(["replayed"]) },
      { after: "session/prompt", configOptions: sessionOptions(["low", "high"], "low") },
    ];
    const f = await fixture({ [model]: variantConfig(["low", "high"]) }, { FAKE_ACP_CONFIG_UPDATES: JSON.stringify(updates) });
    const { done, events } = await f.run();
    expect(done).toMatchObject({ ok: true });
    const variants = events.filter((event) => event.type === "session.model-variants");
    expect(variants.map((event) => event.variants.currentValue)).toEqual(["low", "high", "low"]);
    expect(variants.every((event) => event.threadId === "variant-thread")).toBe(true);
  });

  it("does not overwrite a newer notification with the effort acknowledgement", async () => {
    const f = await fixture({ [model]: variantConfig(["low", "high"]) }, {
      FAKE_ACP_CONFIG_UPDATES: JSON.stringify([{ after: "effort", configOptions: sessionOptions(["low"], "low") }]),
    });
    expect((await f.run({ variant: "high" })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
  });

  it.each(["opencode/x-preview-f-free", "opencode-go/ox-alpha-free"])(
    "runs a retired saved free model %s on another free one and says so once",
    async (retired) => {
      const free = "opencode/deepseek-v4.1-flash-free";
      const f = await fixture({ [free]: variantConfig(["low", "high"]) }, { FAKE_ACP_MODELS: [model, free].join(",") });
      const first = await f.run({ model: retired, variant: "high" });
      expect(first.done).toMatchObject({ ok: true });
      const notices = first.events.filter((event) => event.type === "runtime.notice");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ message: expect.stringContaining(retired) });
      expect(notices[0]).toMatchObject({ message: expect.stringContaining(free) });
      expect(first.events.find((event) => event.type === "session.started")).toMatchObject({ model: free });
      expect(first.events.filter((event) => event.type === "session.model-variants").at(-1)).toMatchObject({ model: free });
      expect(f.calls().map(({ params }) => params.value)).toEqual([free]);

      const second = await f.run({ model: retired });
      expect(second.done).toMatchObject({ ok: true });
      expect(second.events.some((event) => event.type === "runtime.notice")).toBe(false);
    },
  );

  it("is stored as a status row the person always sees", () => {
    const source = readFileSync(new URL("../../index.ts", import.meta.url), "utf8");
    const handler = source.slice(source.indexOf('case "runtime.notice":'), source.indexOf('case "runtime.error":'));
    expect(handler).toContain('role: "bot", kind: "activity", tool: { ...runtimeNoticeTool(event), name: `notice: ${event.message.slice(0, 400)}` }');
    const message = "Retired model ".repeat(30);
    expect(runtimeNoticeTool({ message })).toEqual({ name: `notice: ${message.slice(0, 240)}`, ok: true });
  });

  it("still switches to a model the session offers", async () => {
    const f = await fixture({});
    expect((await f.run({ model: secondModel })).done).toMatchObject({ ok: true });
    expect(f.calls().map((entry) => entry.params)).toEqual([{ sessionId: "fake-acp-session", configId: "model", value: secondModel }]);
  });
});

describe("OpenCode model choice without a saved model", () => {
  const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
  afterEach(async () => {
    for (const entry of fixtures.splice(0)) {
      entry.recorder.stop();
      await entry.instance.dispose();
      await removeTempDir(entry.scratch);
    }
    resetOpenCodeModelCache();
  });

  it("runs a free model, not OpenCode's own paid default", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-paid-default-"));
    const dump = join(scratch, "rpc");
    const driver = createOpenCodeDriver(async () => ({ default: "", options: [] }));
    const instance = await driver.create({
      instanceId: "opencode-paid-default", displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "fixture-key",
        FAKE_ACP_MODELS: "opencode/claude-sonnet-5-5,opencode/longcat-2.5-preview-free", FAKE_ACP_DUMP: dump,
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    await instance.adapter.sendTurn({ threadId: "t-no-model", text: "hello" });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.find((event) => event.type === "session.started")).toMatchObject({
      model: "opencode/longcat-2.5-preview-free",
    });
    expect(recorder.events.some((event) => event.type === "runtime.notice")).toBe(false);
    expect(JSON.parse(readFileSync(`${dump}.config.json`, "utf8"))).toEqual([{
      method: "session/set_config_option",
      params: { sessionId: "fake-acp-session", configId: "model", value: "opencode/longcat-2.5-preview-free" },
    }]);
  });
});

describe("OpenCode ready only through its free models", () => {
  const noKeys = { OPENCODE_API_KEY: "", OPENCODE_AUTH_CONTENT: "", ...Object.fromEntries(OPENCODE_PROVIDER_ENV.map((key) => [key, ""])) };
  async function snapshotWith(models: ModelCatalog, environment: Record<string, string> = {}, login?: Record<string, unknown>) {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-fallback-"));
    if (login) {
      mkdirSync(join(scratch, "data", "opencode"), { recursive: true });
      writeFileSync(join(scratch, "data", "opencode", "auth.json"), JSON.stringify(login));
    }
    resetOpenCodeModelCache();
    const driver = createOpenCodeDriver(async () => models);
    const instance = await driver.create({
      instanceId: "opencode-fallback",
      displayName: "OpenCode",
      environment: { HOME: scratch, USERPROFILE: scratch, XDG_DATA_HOME: join(scratch, "data"), ...noKeys, ...environment },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      return await instance.snapshot();
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
      resetOpenCodeModelCache();
    }
  }

  it("is a free fallback with only Zen's models and no login or key", async () => {
    expect(await snapshotWith(catalog("opencode/big-pickle", "opencode/grok-code"))).toMatchObject({ authenticated: true, freeFallback: true });
    // A local model the app found is not the person signing OpenCode in to anything.
    expect(await snapshotWith({ default: "opencode/big-pickle", options: [
      { id: "opencode/big-pickle", label: "Big Pickle" }, { id: "ollama/qwen3", label: "Qwen 3", custom: true },
    ] })).toMatchObject({ freeFallback: true });
  });

  it("is a normal AI with an OpenCode login, an OpenCode key, or a provider key", async () => {
    const zen = catalog("opencode/big-pickle");
    for (const snapshot of [
      await snapshotWith(zen, {}, { opencode: { type: "oauth", access: "acc-token", refresh: "ref-token" } }),
      await snapshotWith(zen, { OPENCODE_API_KEY: "zen-key" }),
      await snapshotWith(zen, { ANTHROPIC_API_KEY: "provider-key" }),
    ]) {
      expect(snapshot.authenticated).toBe(true);
      expect(snapshot).not.toHaveProperty("freeFallback");
    }
  });

  it("is no fallback with an empty catalog, which is not ready at all; local models alone still are one", () => {
    expect(openCodeFreeFallback(false, { default: "", options: [] })).toBe(false);
    expect(openCodeFreeFallback(false, { default: "ollama/qwen3", options: [{ id: "ollama/qwen3", label: "Qwen 3", custom: true }] })).toBe(true);
    expect(openCodeFreeFallback(true, catalog("opencode/big-pickle"))).toBe(false);
  });

  it("is a normal AI when OpenCode offers another provider's models", async () => {
    const snapshot = await snapshotWith(catalog("opencode/big-pickle", "openrouter/vendor/model-v2"));
    expect(snapshot.authenticated).toBe(true);
    expect(snapshot).not.toHaveProperty("freeFallback");
  });
});

describe("OpenCode one-off calls (connection checks, memory upkeep)", () => {
  it("file their session under OpenMaus's own OpenCode project, never the global one the person's other folders share", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-oneshot-"));
    const requests = join(scratch, "requests.jsonl");
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-oneshot",
      displayName: "OpenCode",
      environment: { XDG_DATA_HOME: join(scratch, "data"), OPENCODE_API_KEY: "", FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_RPC_APPEND_FILE: requests },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.generateMemoryText!("This is a connection check. Reply with the single word OK.").catch(() => "");
      const folders = readFileSync(requests, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; cwd: string });
      const opened = folders.find((request) => request.method === "session/new")!;
      const project = realpathSync(join(DATA_DIR, "providers", "opencode", "discovery"));
      expect(relative(project, opened.cwd).startsWith("..")).toBe(false);
      expect(existsSync(join(project, ".git"))).toBe(true);
      // The one-off's own folder inside it is gone again.
      expect(existsSync(opened.cwd)).toBe(false);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });
});

describe("OpenCode without Node.js", () => {
  const release = OpenCodeDriver.install?.standalone;

  it.each([
    ["darwin-arm64", "opencode"], ["darwin-x64", "opencode"], ["linux-x64", "opencode"], ["linux-arm64", "opencode"],
    ["linux-x64-musl", "opencode"], ["linux-arm64-musl", "opencode"], ["win32-x64", "opencode.exe"], ["win32-arm64", "opencode.exe"],
  ])("has a pinned %s build on OpenCode's own release, from a host the installer accepts", (platform, executable) => {
    const asset = standaloneAssetFor(release, platform);
    expect(asset?.executable).toBe(executable);
    const url = new URL(asset!.url);
    expect(url.protocol).toBe("https:");
    expect(release!.hosts).toContain(url.hostname);
    expect(url.pathname).toBe(`/anomalyco/opencode/releases/download/v${release!.version}/${url.pathname.split("/").at(-1)}`);
    expect(asset!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(asset!.executableSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("offers Settings' Install button with no npm on this machine", () => {
    expect(serverInstallFor(OpenCodeDriver.install, false)).toMatchObject({ standalone: { version: release!.version } });
  });

  it.skipIf(process.platform === "win32").each([
    ["the app's own copy with OpenCode's self-updater off", true],
    ["a copy the person installed with its updater left alone", false],
  ])("runs %s", async (_label, appCopy) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-autoupdate-"));
    const dump = join(scratch, "env.json");
    let cli = FAKE_CLI;
    if (appCopy) {
      const version = join(standaloneEngineDir("opencode"), release!.version);
      mkdirSync(version, { recursive: true });
      cli = join(version, "opencode");
      writeFileSync(cli, `#!/bin/sh\nexec '${FAKE_CLI}' "$@"\n`, { mode: 0o755 });
    }
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: `opencode-autoupdate-${appCopy}`, displayName: "OpenCode", enabled: true,
      config: { cli, fullAuto: false, workspace: scratch },
      environment: { HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-autoupdate", botId: "bot-7", text: "hi", model: "opencode/big-pickle", approvalMode: "full" });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const env = (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env;
      expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe(appCopy ? "1" : undefined);
    } finally {
      recorder.stop();
      await instance.dispose();
      await removeTempDir(standaloneEngineDir("opencode"));
      await removeTempDir(scratch);
    }
  });
});

describe.skipIf(process.platform === "win32")("which OpenCode runs", () => {
  async function runTurn(scratch: string, log: string, withOwnCopy: boolean) {
    const original = process.env.PATH, sealed = process.env.OMB_TEST_SEALED_PATH;
    const dump = join(scratch, "env.json");
    const copy = (folder: string, label: string) => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "opencode"), `#!/bin/sh\necho ${label} >> '${log}'\nexec '${FAKE_CLI}' "$@"\n`, { mode: 0o755 });
    };
    const own = join(scratch, "own-bin");
    if (withOwnCopy) copy(own, "own");
    // A copy npm put in the app's folder before OpenCode had its own build, and the app's own build.
    copy(enginesBinDir(), "npm");
    copy(join(standaloneEngineDir("opencode"), "bin"), "standalone");
    // Only these copies and node: a real OpenCode on this computer (Homebrew, npm) must never answer the test's turn.
    process.env.OMB_TEST_SEALED_PATH = "1";
    process.env.PATH = withOwnCopy ? `${own}${delimiter}${dirname(process.execPath)}` : dirname(process.execPath);
    resetPathCacheForTests();
    registerPathDir(enginesBinDir());
    registerFallbackPathDir(join(standaloneEngineDir("opencode"), "bin"));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: `opencode-which-${withOwnCopy}`, displayName: "OpenCode", enabled: true,
      config: { cli: "opencode", fullAuto: false, workspace: scratch },
      environment: { HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-which", botId: "bot-7", text: "hi", model: "opencode/big-pickle", approvalMode: "full" });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      return (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env;
    } finally {
      recorder.stop();
      await instance.dispose();
      process.env.PATH = original;
      if (sealed === undefined) delete process.env.OMB_TEST_SEALED_PATH;
      else process.env.OMB_TEST_SEALED_PATH = sealed;
      resetPathCacheForTests();
    }
  }

  let scratch = "";
  afterEach(async () => {
    await removeTempDir(enginesBinDir());
    await removeTempDir(standaloneEngineDir("opencode"));
    if (scratch) await removeTempDir(scratch);
    scratch = "";
  });

  it("runs the person's own copy ahead of the one npm put in the app's folder, with its updater left alone", async () => {
    scratch = mkdtempSync(join(tmpdir(), "omb-opencode-which-"));
    const log = join(scratch, "runs.log");
    const env = await runTurn(scratch, log, true);
    expect([...new Set(readFileSync(log, "utf8").trim().split("\n"))]).toEqual(["own"]);
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBeUndefined();
    expect(env.PATH.split(delimiter).at(-1)).toBe(enginesBinDir());
  });

  it("runs the app's own build ahead of the npm copy, with OpenCode's self-updater off", async () => {
    scratch = mkdtempSync(join(tmpdir(), "omb-opencode-which-"));
    const log = join(scratch, "runs.log");
    const env = await runTurn(scratch, log, false);
    expect([...new Set(readFileSync(log, "utf8").trim().split("\n"))]).toEqual(["standalone"]);
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
  });
});
