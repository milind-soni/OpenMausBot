import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderDriver, ProviderInstance, TextGenerationUsage } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { droidFixture } from "../../testing/droid-fixture.ts";
import * as procs from "../../procs.ts";
import { encodeInjectId } from "../local-inject.ts";
import { BACKGROUND_TEXT_TIMEOUT_MS } from "./background-text.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { droidInjectId } from "./droid.ts";
import { GeminiAgentDriver } from "./gemini.ts";
import { GrokAgentDriver } from "./grok.ts";
import { QwenAgentDriver } from "./qwen.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const ENV_KEYS = ["FAKE_ACP_MODE", "FAKE_ACP_DUMP", "FAKE_ACP_TEXT_REPLY", "FAKE_ACP_TEXT_USAGE", "FAKE_ACP_MODELS", "FAKE_ACP_SESSION_MODELS", "FAKE_ACP_MODEL_STICKS", "FAKE_ACP_VARIANTS", "FAKE_ACP_VARIANT_STICKS", "FAKE_ACP_CONFIG_UPDATES", "FAKE_ACP_AUTH_METHOD", "FAKE_ACP_EXPECTED_API_KEY"];

describe("ACP memory one-shot (generateMemoryText)", () => {
  let instance: ProviderInstance | undefined;
  let scratch: string;

  const create = async (driver: ProviderDriver<AcpConfig>) => {
    instance = await driver.create({ instanceId: "acp-memory-test", displayName: "ACP memory", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: true } });
    return instance;
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-acp-memory-test-"));
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    await instance?.dispose();
    instance = undefined;
    await removeTempDir(scratch);
  });

  it.each([
    ["grok cli", GrokAgentDriver],
    ["gemini", GeminiAgentDriver],
    ["qwen", QwenAgentDriver],
  ])("answers with the engine's own text on %s, in a fresh session with no MCP servers", async (_name, driver) => {
    process.env.FAKE_ACP_TEXT_REPLY = '[{"text":"The person likes jazz","kind":"preference"}]';
    process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
    const engine = await create(driver);
    expect(engine.generateText).toBeUndefined();
    const usage: TextGenerationUsage[] = [];
    const answer = await engine.generateMemoryText!("You are the CAPTURE step", { onUsage: (row) => usage.push(row) });
    expect(answer).toBe('[{"text":"The person likes jazz","kind":"preference"}]');
    const session = JSON.parse(readFileSync(`${process.env.FAKE_ACP_DUMP}.session.json`, "utf8"));
    expect(session.mcpServers).toEqual([]);
    expect(session.cwd).toMatch(/omb-acp-memory-/);
    expect(existsSync(session.cwd)).toBe(false);
    expect(usage).toEqual([expect.objectContaining({ input: 12, output: 4 })]);
  });

  it.each([
    ["beside the input", { inputTokens: 5030, outputTokens: 3, cachedReadTokens: 152960, totalTokens: 157993 }, { input: 157990, output: 3, cachedInput: 152960 }],
    ["inside the input", { inputTokens: 1000, outputTokens: 10, cachedReadTokens: 800, totalTokens: 1010 }, { input: 1000, output: 10, cachedInput: 800 }],
    ["as zero", { inputTokens: 900, outputTokens: 20, cachedReadTokens: 0, totalTokens: 920 }, { input: 900, output: 20, cachedInput: 0 }],
    ["not at all", { inputTokens: 900, outputTokens: 20, totalTokens: 920 }, { input: 900, output: 20 }],
    ["with overflowing cache reads", { inputTokens: 1e308, outputTokens: 10, cachedReadTokens: 1e308 }, { input: 1e308, output: 10 }],
    ["with no input count", { outputTokens: 20, cachedReadTokens: 800 }, { output: 20 }],
  ])("books cache reads the agent reports %s", async (_name, reported, booked) => {
    process.env.FAKE_ACP_TEXT_REPLY = "[]";
    process.env.FAKE_ACP_TEXT_USAGE = JSON.stringify(reported);
    const usage: TextGenerationUsage[] = [];
    await (await create(GeminiAgentDriver)).generateMemoryText!("prompt", { onUsage: (row) => usage.push(row) });
    expect(usage).toEqual([{ model: usage[0]?.model, ...booked }]);
  });

  it("runs in the interactive mode even on an instance set to full auto", async () => {
    process.env.FAKE_ACP_TEXT_REPLY = "[]";
    process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
    await (await create(GeminiAgentDriver)).generateMemoryText!("prompt");
    const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP, "utf8"));
    expect(argv).toEqual(["--acp"]);
  });

  it("runs Grok in its default permission mode even on an instance set to full auto", async () => {
    process.env.FAKE_ACP_TEXT_REPLY = "[]";
    process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
    await (await create(GrokAgentDriver)).generateMemoryText!("prompt");
    const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP, "utf8"));
    expect(argv.slice(0, 2)).toEqual(["--permission-mode", "default"]);
  });

  it("fails closed when the agent reaches for a tool", async () => {
    const engine = await create(QwenAgentDriver);
    // the default fake turn streams text and then a tool call
    await expect(engine.generateMemoryText!("prompt")).rejects.toThrow(/tried to use a tool/);
  });

  it("refuses a permission request instead of answering it", async () => {
    process.env.FAKE_ACP_MODE = "permission";
    const engine = await create(QwenAgentDriver);
    await expect(engine.generateMemoryText!("prompt")).rejects.toThrow(/may not use|tried to use a tool/);
  });

  it("waits as long as the caller's options say", async () => {
    process.env.FAKE_ACP_MODE = "hang";
    const engine = await create(QwenAgentDriver);
    const started = Date.now();
    await expect(engine.generateMemoryText!("prompt", { timeoutMs: 500 })).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(BACKGROUND_TEXT_TIMEOUT_MS);
  });

  it("stops on abort", async () => {
    process.env.FAKE_ACP_MODE = "hang";
    const engine = await create(QwenAgentDriver);
    const controller = new AbortController();
    const pending = engine.generateMemoryText!("prompt", { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it.each([false, true])("waits for process shutdown before removing its folder (tool refusal: %s)", async (refused) => {
    if (!refused) process.env.FAKE_ACP_TEXT_REPLY = "[]";
    const engine = await create(QwenAgentDriver);
    const kill = procs.killCliTree;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const stop = vi.spyOn(procs, "killCliTree").mockImplementation(async (child, timeout) => {
      await gate;
      return kill(child, timeout);
    });
    let settled = false;
    const pending = engine.generateMemoryText!("prompt").then(
      (text) => { settled = true; return text; },
      (error: Error) => { settled = true; return error; },
    );
    try {
      await expect.poll(() => stop.mock.calls.length).toBe(1);
      expect(settled).toBe(false);
    } finally {
      release();
      await pending;
      await Promise.all(stop.mock.calls.map(([child]) => kill(child)));
      stop.mockRestore();
    }
    const outcome = await pending;
    if (refused) expect(outcome).toEqual(expect.objectContaining({ message: expect.stringMatching(/tried to use a tool/) }));
    else expect(outcome).toBe("[]");
  });

  describe("on an engine that picks its model in the session", () => {
    const support: AcpSupport = {
      driverKind: "session-model-test", displayName: "Session model", models: { default: "m-default", options: [{ id: "m-default", label: "m-default" }, { id: "m-bot", label: "m-bot" }] },
      defaultCli: FAKE_CLI, nativeSource: "session-model-test.acp", loginNote: "sign in", spawnArgs: () => [],
      pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true, selectModel: { configId: "model" },
    };
    const promptedModels = () => readFileSync(`${process.env.FAKE_ACP_DUMP}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line).model);
    beforeEach(() => {
      process.env.FAKE_ACP_TEXT_REPLY = "[]";
      process.env.FAKE_ACP_MODELS = "m-default,m-bot";
      process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
    });

    it("runs on the bot's own model, not the session's default, and books it there", async () => {
      const usage: TextGenerationUsage[] = [];
      await (await create(createAcpDriver(support))).generateMemoryText!("prompt", { fallback: { model: "m-bot", refused: new Set<string>(), onRefused: () => {} }, onUsage: (row) => usage.push(row) });
      expect(promptedModels()).toEqual(["m-bot"]);
      expect(usage).toEqual([expect.objectContaining({ model: "m-bot" })]);
    });

    it("keeps the session's default when the session does not offer the bot's model", async () => {
      await (await create(createAcpDriver(support))).generateMemoryText!("prompt", { fallback: { model: "m-gone", refused: new Set<string>(), onRefused: () => {} } });
      expect(promptedModels()).toEqual(["m-default"]);
    });

    it("declines a meeting before sending it to an unselected model", async () => {
      const engine = await create(createAcpDriver(support));
      await expect(engine.generateMemoryText!("private meeting", { model: "m-gone", requireModel: true })).rejects.toThrow(/m-gone/);
      expect(existsSync(`${process.env.FAKE_ACP_DUMP}.prompts.jsonl`)).toBe(false);
    });

    it("does not silently substitute the default if a meeting model can no longer be resolved", async () => {
      const engine = await create(createAcpDriver({ ...support, resolveTurnModel: () => { throw new Error("removed"); } }));
      await expect(engine.generateMemoryText!("private meeting", { model: "m-bot", requireModel: true })).rejects.toThrow(/m-bot/);
      expect(existsSync(`${process.env.FAKE_ACP_DUMP}.prompts.jsonl`)).toBe(false);
    });

    it("stops before the prompt when the session stays on another model after the switch", async () => {
      process.env.FAKE_ACP_MODEL_STICKS = "1";
      const engine = await create(createAcpDriver(support));
      await expect(engine.generateMemoryText!("prompt", { fallback: { model: "m-bot", refused: new Set<string>(), onRefused: () => {} } })).rejects.toThrow("did not switch to m-bot (still m-default)");
      expect(existsSync(`${process.env.FAKE_ACP_DUMP}.prompts.jsonl`)).toBe(false);
    });

    describe("from ACP's older models list", () => {
      const legacy = { ...support, selectModel: { configId: "model", allowLegacy: true } };
      const switches = () => JSON.parse(readFileSync(`${process.env.FAKE_ACP_DUMP}.config.json`, "utf8")).map((call: { method: string; params: { modelId?: string } }) => [call.method, call.params.modelId]);
      beforeEach(() => {
        delete process.env.FAKE_ACP_MODELS;
        process.env.FAKE_ACP_SESSION_MODELS = "m-default,m-bot";
      });

      it("switches a meeting to the bot's model and books it there", async () => {
        const usage: TextGenerationUsage[] = [];
        await (await create(createAcpDriver(legacy))).generateMemoryText!("meeting", { model: "m-bot", requireModel: true, onUsage: (row) => usage.push(row) });
        expect(switches()).toEqual([["session/set_model", "m-bot"]]);
        expect(usage).toEqual([expect.objectContaining({ model: "m-bot" })]);
      });

      it("declines a meeting when the model is not listed, or the engine refuses the switch or takes no such request", async () => {
        await expect((await create(createAcpDriver(legacy))).generateMemoryText!("meeting", { model: "m-gone", requireModel: true })).rejects.toThrow(/m-gone is unavailable/);
        await instance!.dispose();
        await expect((await create(createAcpDriver(support))).generateMemoryText!("meeting", { model: "m-bot", requireModel: true })).rejects.toThrow(/m-bot is unavailable/);
        expect(existsSync(`${process.env.FAKE_ACP_DUMP}.config.json`)).toBe(false);
        await instance!.dispose();
        process.env.FAKE_ACP_MODE = "set-model-internal-error";
        await expect((await create(createAcpDriver(legacy))).generateMemoryText!("meeting", { model: "m-bot", requireModel: true })).rejects.toThrow(/model switch failed/);
      });
    });

    describe("with reasoning levels per model", () => {
      const levels = { ...support, modelVariants: true };
      const ranOn = () => JSON.parse(readFileSync(`${process.env.FAKE_ACP_DUMP}.selection.json`, "utf8"));
      beforeEach(() => {
        process.env.FAKE_ACP_VARIANTS = JSON.stringify({ "m-bot": { id: "effort", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] } });
      });

      it("runs on the level picked for the bot's model", async () => {
        const engine = await create(createAcpDriver(levels));
        await engine.generateMemoryText!("meeting", { model: "m-bot", variant: "low", requireModel: true });
        expect(ranOn()).toMatchObject({ model: "m-bot", variant: "low" });
      });

      it.each([["session/new", "m-default"], ["model", "m-bot"]])("goes by the levels sent right behind the answer to %s, not the ones in it", async (after, model) => {
        const effort = (...ids: string[]) => ({ id: "effort", currentValue: "low", options: ids.map((value) => ({ value, name: value })) });
        process.env.FAKE_ACP_VARIANTS = JSON.stringify({ [model]: effort("low", "high") });
        process.env.FAKE_ACP_CONFIG_UPDATES = JSON.stringify([{ after, configOptions: [{ type: "select", ...effort("low") }] }]);
        const engine = await create(createAcpDriver(levels));
        await expect(engine.generateMemoryText!("meeting", { model, variant: "high", requireModel: true })).rejects.toThrow(`${model} (high) is unavailable`);
      });

      it("picks the level once the engine's own setup has picked the model", async () => {
        const engine = await create(createAcpDriver({
          ...levels, selectModel: undefined,
          configureSession: async ({ request, sessionId, turn }) => { await request("session/set_config_option", { sessionId, configId: "model", value: turn.model }); },
        }));
        await engine.generateMemoryText!("meeting", { model: "m-bot", variant: "low", requireModel: true });
        expect(ranOn()).toMatchObject({ model: "m-bot", variant: "low" });
      });

      it("declines a meeting when the level is gone or does not take, and leaves other work on the model's own", async () => {
        const engine = await create(createAcpDriver(levels));
        await expect(engine.generateMemoryText!("meeting", { model: "m-bot", variant: "max", requireModel: true })).rejects.toThrow(/m-bot \(max\) is unavailable/);
        process.env.FAKE_ACP_VARIANT_STICKS = "1";
        await engine.dispose();
        await expect((await create(createAcpDriver(levels))).generateMemoryText!("meeting", { model: "m-bot", variant: "low", requireModel: true })).rejects.toThrow("did not switch to low (still high)");
        expect(existsSync(`${process.env.FAKE_ACP_DUMP}.prompts.jsonl`)).toBe(false);
        await instance!.generateMemoryText!("memory", { model: "m-bot", variant: "max" });
        expect(ranOn()).toMatchObject({ model: "m-bot", variant: "high" });
      });
    });

    it("sends authenticate with its _meta before the one-shot session/new", async () => {
      process.env.FAKE_ACP_MODE = "auth-required-api-key";
      process.env.FAKE_ACP_AUTH_METHOD = "devin-browser";
      process.env.FAKE_ACP_EXPECTED_API_KEY = "fixture-key";
      const engine = await create(createAcpDriver({
        ...support, pickAuthMethod: () => "devin-browser", authMeta: () => ({ api_key: "fixture-key" }),
      }));
      expect(await engine.generateMemoryText!("prompt")).toBe("[]");
      expect(JSON.parse(readFileSync(`${process.env.FAKE_ACP_DUMP}.authenticate.json`, "utf8"))).toEqual({
        methodId: "devin-browser", _meta: { api_key: "fixture-key" },
      });
    });

    it("keeps the session's default when the engine can no longer route the bot's model", async () => {
      const resolveTurnModel = () => { throw new Error("model is no longer configured"); };
      await (await create(createAcpDriver({ ...support, resolveTurnModel }))).generateMemoryText!("prompt", { fallback: { model: "m-bot", refused: new Set<string>(), onRefused: () => {} } });
      expect(promptedModels()).toEqual(["m-default"]);
    });

    it("attempts a known unlisted catalog model under allowLegacy:configure and requires confirmation", async () => {
      const custom = await droidFixture({
        apiKey: "fixture",
        settings: { customModels: [{ id: "custom:my-byok", model: "my-byok", displayName: "My BYOK" }] },
      });
      try {
        const usage: TextGenerationUsage[] = [];
        await custom.instance.generateMemoryText!("meeting", { model: "custom:my-byok", requireModel: true, onUsage: (row) => usage.push(row) });
        expect(usage).toEqual([expect.objectContaining({ model: "custom:my-byok" })]);
        await expect(custom.instance.generateMemoryText!("meeting", { model: "m-unknown", requireModel: true }))
          .rejects.toMatchObject({ code: "model_unavailable" });
      } finally {
        await custom.dispose();
      }

      const injected = await droidFixture();
      try {
        const wire = droidInjectId("omlx", "qwen");
        const usage: TextGenerationUsage[] = [];
        await injected.instance.generateMemoryText!("meeting", { model: encodeInjectId("omlx", "qwen"), requireModel: true, onUsage: (row) => usage.push(row) });
        expect(usage).toEqual([expect.objectContaining({ model: wire })]);
        expect(injected.calls("session/prompt")).toMatchObject([{ key: "local" }]);
      } finally {
        await injected.dispose();
      }

      const sticky = await droidFixture({
        profile: "stick-model",
        apiKey: "fixture",
        settings: { customModels: [{ id: "custom:my-byok", model: "my-byok", displayName: "My BYOK" }] },
      });
      try {
        await expect(sticky.instance.generateMemoryText!("meeting", { model: "custom:my-byok", requireModel: true }))
          .rejects.toThrow("did not switch to custom:my-byok (still first)");
        expect(sticky.calls("session/prompt")).toEqual([]);
      } finally {
        await sticky.dispose();
      }
    });

    it.each([
      { profile: "reset-after-switch", variant: undefined, error: /did not switch to custom:my-byok \(still first\)/ },
      { profile: "reset-at-mode", variant: undefined, error: /changed model to first before the prompt/ },
      { profile: "reset-at-variant", variant: "xhigh", error: /changed model to first before the prompt/ },
    ])("aborts without prompting or billing when the model resets ($profile)", async ({ profile, variant, error }) => {
      const reset = await droidFixture({
        profile,
        apiKey: "fixture",
        settings: { customModels: [{ id: "custom:my-byok", model: "my-byok", displayName: "My BYOK" }] },
      });
      try {
        const usage: TextGenerationUsage[] = [];
        await expect(reset.instance.generateMemoryText!("meeting", {
          model: "custom:my-byok",
          ...(variant ? { variant } : {}),
          requireModel: true,
          onUsage: (row) => usage.push(row),
        })).rejects.toThrow(error);
        expect(reset.calls("session/prompt")).toEqual([]);
        expect(usage).toEqual([]);
      } finally {
        await reset.dispose();
      }
    });
  });

  describe("on Grok (slug via -m and session/set_model)", () => {
    const botModel = (model: string) => ({ model, refused: new Set<string>(), onRefused: () => {} });

    beforeEach(() => {
      process.env.FAKE_ACP_TEXT_REPLY = "[]";
      process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
      process.env.FAKE_ACP_SESSION_MODELS = "grok-4.7,omni-combo-fast,explicit-combo";
    });

    it("carries the bot's configured model via -m and session/set_model and books usage to it", async () => {
      const usage: TextGenerationUsage[] = [];
      await (await create(GrokAgentDriver)).generateMemoryText!("prompt", { fallback: botModel("omni-combo-fast"), onUsage: (row) => usage.push(row) });
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv).toContain("-m");
      expect(argv[argv.indexOf("-m") + 1]).toBe("omni-combo-fast");
      const configCalls = JSON.parse(readFileSync(`${process.env.FAKE_ACP_DUMP}.config.json`, "utf8"));
      expect(configCalls).toContainEqual(expect.objectContaining({ method: "session/set_model", params: expect.objectContaining({ modelId: "omni-combo-fast" }) }));
      expect(usage).toEqual([expect.objectContaining({ model: "omni-combo-fast" })]);
    });

    it("skips session/set_model when session/new already starts on the requested model", async () => {
      process.env.FAKE_ACP_SESSION_MODELS = "omni-combo-fast,grok-4.7";
      const usage: TextGenerationUsage[] = [];
      await (await create(GrokAgentDriver)).generateMemoryText!("prompt", { fallback: botModel("omni-combo-fast"), onUsage: (row) => usage.push(row) });
      expect(existsSync(`${process.env.FAKE_ACP_DUMP}.config.json`)).toBe(false);
      expect(usage).toEqual([expect.objectContaining({ model: "omni-combo-fast" })]);
    });

    it("surfaces offered models when Grok rejects session/set_model with -32602 Invalid params", async () => {
      process.env.FAKE_ACP_MODE = "set-model-invalid-params";
      const engine = await create(GrokAgentDriver);
      await expect(engine.generateMemoryText!("prompt", { fallback: botModel("unlisted-slug") }))
        .rejects.toThrow("this Grok sign-in offers grok-4.7, omni-combo-fast and explicit-combo");
    });

    it.each(["--evil", "bad model", "../x", "default", ""])("never passes an unsafe slug (%j) to -m or session/set_model", async (bad) => {
      await (await create(GrokAgentDriver)).generateMemoryText!("prompt", { model: bad, fallback: botModel(bad) });
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv).not.toContain("-m");
      expect(existsSync(`${process.env.FAKE_ACP_DUMP}.config.json`)).toBe(false);
    });
  });

  describe("on an engine that takes its one-shot model on argv", () => {
    const botModel = (model: string) => ({ model, refused: new Set<string>(), onRefused: () => {} });
    const ArgvModelDriver = createAcpDriver({
      driverKind: "argv-model-test", displayName: "Argv model", models: { default: "m-default", options: [{ id: "m-default", label: "m-default" }] },
      defaultCli: FAKE_CLI, nativeSource: "argv-model-test.acp", loginNote: "sign in",
      spawnArgs: (_c, turn) => (turn.model ? ["-m", turn.model] : []),
      pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true,
      oneShotModel: (model) => model,
    });

    beforeEach(() => {
      process.env.FAKE_ACP_TEXT_REPLY = "[]";
      process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
    });

    it("carries the bot's configured model via -m and books usage to it", async () => {
      const usage: TextGenerationUsage[] = [];
      await (await create(ArgvModelDriver)).generateMemoryText!("prompt", { fallback: botModel("omni-combo-fast"), onUsage: (row) => usage.push(row) });
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv).toContain("-m");
      expect(argv[argv.indexOf("-m") + 1]).toBe("omni-combo-fast");
      expect(usage).toEqual([expect.objectContaining({ model: "omni-combo-fast" })]);
    });

    it("lets an explicit model override the bot fallback", async () => {
      await (await create(ArgvModelDriver)).generateMemoryText!("prompt", { model: "explicit-combo", fallback: botModel("omni-combo-fast") });
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv).toContain("-m");
      expect(argv[argv.indexOf("-m") + 1]).toBe("explicit-combo");
    });

    it("omits -m when neither model nor fallback is supplied", async () => {
      await (await create(ArgvModelDriver)).generateMemoryText!("prompt");
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv).not.toContain("-m");
      expect(existsSync(`${process.env.FAKE_ACP_DUMP}.config.json`)).toBe(false);
    });

    it("leaves other non-selectModel engines (Gemini) unchanged", async () => {
      await (await create(GeminiAgentDriver)).generateMemoryText!("prompt", { model: "omni-combo-fast", fallback: botModel("omni-combo-fast") });
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv).not.toContain("-m");
    });

    it("passes the chosen Gemini model on the same command line as a normal turn for meetings", async () => {
      await (await create(GeminiAgentDriver)).generateMemoryText!("prompt", { model: "gemini-2.5-pro", requireModel: true });
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv.slice(-2)).toEqual(["-m", "gemini-2.5-pro"]);
    });

    it("gives a meeting the engine's own id for its model, and declines when there is none", async () => {
      const support = (resolveTurnModel: AcpSupport["resolveTurnModel"]): AcpSupport => ({
        driverKind: "resolved-model-test", displayName: "Resolved model", models: { default: "m-default", options: [{ id: "m-default", label: "m-default" }] },
        defaultCli: FAKE_CLI, nativeSource: "resolved-model-test.acp", loginNote: "sign in",
        spawnArgs: (_c, turn) => (turn.model ? ["-m", turn.model] : []),
        pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true, resolveTurnModel,
      });
      const engine = await create(createAcpDriver(support((model) => model?.replace("omlx::", "custom:"))));
      await engine.generateMemoryText!("meeting", { model: "omlx::local-model", requireModel: true });
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv.slice(-2)).toEqual(["-m", "custom:local-model"]);
      await engine.dispose();
      await expect((await create(createAcpDriver(support(() => { throw new Error("removed"); })))).generateMemoryText!("meeting", { model: "omlx::gone", requireModel: true }))
        .rejects.toThrow(/omlx::gone is unavailable/);
    });

    it("ignores a throwing oneShotModel hook and falls back to the stock turn", async () => {
      const support: AcpSupport = {
        driverKind: "oneshot-throw-test", displayName: "OneShot throw", models: { default: "m-default", options: [{ id: "m-default", label: "m-default" }] },
        defaultCli: FAKE_CLI, nativeSource: "oneshot-throw-test.acp", loginNote: "sign in",
        spawnArgs: (_c, turn) => (turn.model ? ["-m", turn.model] : []),
        pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true,
        oneShotModel: () => { throw new Error("boom"); },
      };
      await (await create(createAcpDriver(support))).generateMemoryText!("prompt", { fallback: botModel("m-bot") });
      const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP!, "utf8"));
      expect(argv).not.toContain("-m");
    });
  });

  it("is absent on an engine that opts out", async () => {
    const support: AcpSupport = {
      driverKind: "opt-out-test", displayName: "Opt out", models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: FAKE_CLI, nativeSource: "opt-out-test.acp", loginNote: "sign in", spawnArgs: () => [],
      pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true, backgroundText: false,
    };
    expect((await create(createAcpDriver(support))).generateMemoryText).toBeUndefined();
  });
});
