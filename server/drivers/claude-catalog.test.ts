import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { readStartupModelCache, readStartupModelCacheEntry, startupModelCachePath, unconfirmedModelCatalog, writeStartupModelCache } from "../startup-model-catalog.ts";
import { ClaudeDriver, readClaudeModelCatalog, STATIC_CLAUDE_MODELS } from "./claude.ts";
import { withOrgBlocks } from "./claude-model-access.ts";
import { mergeClaudeAccountModels } from "./claude-model-extras.ts";
import { withClaudeAccountModels } from "./claude-sign-in.ts";

vi.mock("../box-memory.ts", async (original) => ({
  ...await original<typeof import("../box-memory.ts")>(),
  boxMemory: () => ({ bytes: 16 * 1024 ** 3, cgroupLimit: null }),
}));

// The organization filter reads the account file the CLI keeps. The mock below holds that read, so a refresh
// can wait inside the filter while another one finishes.
const overlap = vi.hoisted(() => {
  let markReached = (): void => {};
  let openGate = (): void => {};
  const state = {
    hold: false,
    insideFilter: Promise.resolve(),
    released: Promise.resolve(),
    arm() {
      state.insideFilter = new Promise<void>((resolve) => { markReached = resolve; });
      state.released = new Promise<void>((resolve) => { openGate = resolve; });
      state.hold = true;
    },
    reached: () => markReached(),
    release: () => openGate(),
  };
  return state;
});

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(async (path: unknown, options?: unknown) => {
      if (overlap.hold && String(path).endsWith(".claude.json")) {
        overlap.hold = false;
        overlap.reached();
        await overlap.released;
      }
      return (actual.readFile as (path: unknown, options?: unknown) => Promise<unknown>)(path, options);
    }),
  };
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");

const scratchDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readClaudeModelCatalog", () => {
  it("returns the official models when settings are missing", () => {
    expect(readClaudeModelCatalog({ HOME: join(tmpdir(), "omb-claude-missing-home") })).toEqual(STATIC_CLAUDE_MODELS);
    expect(STATIC_CLAUDE_MODELS.options).toEqual(expect.arrayContaining([
      { id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000 },
      { id: "claude-fable-5-1", label: "Claude Fable 5.1", older: true },
      { id: "claude-fable-5", label: "Claude Fable 5", older: true },
    ]));
    const ids = STATIC_CLAUDE_MODELS.options.map((option) => option.id);
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-opus-5-6")]).toEqual({ id: "claude-opus-5-6", label: "Claude Opus 5.6", contextWindow: 1_000_000 });
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-opus-5-5")]).toEqual({
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      contextWindow: 1_000_000,
      older: true,
    });
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-opus-5-5[1m]")]).toEqual({
      id: "claude-opus-5-5[1m]",
      label: "Claude Opus 5.5 (1M)",
      contextWindow: 1_000_000,
    });
    expect(ids.indexOf("claude-opus-5-5[1m]")).toBe(ids.indexOf("claude-opus-5-5") + 1);
    expect(ids.indexOf("claude-opus-5-5[1m]")).toBe(ids.indexOf("claude-opus-5") - 1);
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-sonnet-5-5")]).toEqual({
      id: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      contextWindow: 1_000_000,
    });
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-sonnet-5-5[1m]")]).toEqual({
      id: "claude-sonnet-5-5[1m]",
      label: "Claude Sonnet 5.5 (1M)",
      contextWindow: 1_000_000,
    });
    expect(ids.indexOf("claude-sonnet-5-5[1m]")).toBe(ids.indexOf("claude-sonnet-5-5") + 1);
    expect(ids.indexOf("claude-sonnet-5-5[1m]")).toBe(ids.indexOf("claude-sonnet-5") - 1);
    expect(STATIC_CLAUDE_MODELS.default).toBe("claude-sonnet-5-5");
  });

  it("offers the older 4-series models after the current ones, so they sit behind Show all", () => {
    const ids = STATIC_CLAUDE_MODELS.options.map((option) => option.id);
    const older = ["claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5", "claude-sonnet-4-6"];
    expect(ids.slice(-older.length)).toEqual(older);
    expect(STATIC_CLAUDE_MODELS.options.find((option) => option.id === "claude-opus-4-8")).toEqual({ id: "claude-opus-4-8", label: "Claude Opus 4.8", older: true });
    expect(STATIC_CLAUDE_MODELS.options.find((option) => option.id === "claude-sonnet-4-6")).toEqual({ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", older: true });
  });

  it("lists ANTHROPIC_MODEL from the instance environment when settings are missing", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-missing-home-"));
    scratchDirs.push(home);
    const catalog = readClaudeModelCatalog({ HOME: join(home, "missing"), ANTHROPIC_MODEL: "MiniMax-M3" });
    expect(catalog.options).toEqual([...STATIC_CLAUDE_MODELS.options, { id: "MiniMax-M3", label: "MiniMax-M3", custom: true }]);
  });

  it("tags extra settings models as custom and leaves official rows untagged", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        model: "claude-sonnet-5",
        availableModels: [{ id: "my-local-opus", name: "Local Opus" }],
        env: { ANTHROPIC_MODEL: "hosted-qwen" },
      }),
    );

    expect(readClaudeModelCatalog({ HOME: home })).toEqual({
      default: "claude-sonnet-5-5",
      options: [
        ...STATIC_CLAUDE_MODELS.options,
        { id: "my-local-opus", label: "Local Opus", custom: true },
        { id: "hosted-qwen", label: "hosted-qwen", custom: true },
      ],
    });
  });

  it("lists Claude Code's custom model option and non-Claude tier models as custom", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        model: "opus[1m]",
        env: {
          ANTHROPIC_BASE_URL: "https://gateway.example",
          ANTHROPIC_CUSTOM_MODEL_OPTION: "qwen-27b",
          ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Qwen 27B",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5[1m]",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-large[1m]",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen-27b",
          CLAUDE_CODE_SUBAGENT_MODEL: "subagent-model",
        },
      }),
    );

    expect(readClaudeModelCatalog({ HOME: home }).options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "qwen-27b", label: "Qwen 27B", custom: true },
      { id: "glm-large[1m]", label: "glm-large[1m]", custom: true },
    ]);
  });

  it("lists a newer Anthropic model from extraModels with the official rows, not as custom", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ extraModels: [
        { id: "claude-sonnet-future-test", label: "Future Claude Sonnet" },
        "claude-sonnet-future-test[1m]", "omlx::local-qwen",
      ] }),
    );

    expect(readClaudeModelCatalog({ HOME: home }).options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-sonnet-future-test", label: "Future Claude Sonnet" },
      { id: "claude-sonnet-future-test[1m]", label: "claude-sonnet-future-test[1m]" },
      { id: "omlx::local-qwen", label: "omlx::local-qwen", custom: true },
    ]);
  });

  it.each(["settings", "instance"])("keeps an official-looking model override custom for a compatible endpoint in %s", (source) => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-compatible-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    const override = {
      ANTHROPIC_BASE_URL: "https://compatible.example.test/anthropic",
      ANTHROPIC_AUTH_TOKEN: "fake-compatible-key",
      ANTHROPIC_MODEL: "claude-compatible-test",
    };
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      extraModels: [override.ANTHROPIC_MODEL],
      ...(source === "settings" ? { env: override } : {}),
    }));

    const catalog = readClaudeModelCatalog({ HOME: home, ...(source === "instance" ? override : {}) });
    expect(catalog.options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: override.ANTHROPIC_MODEL, label: override.ANTHROPIC_MODEL, custom: true },
    ]);
  });

  it("keeps official-looking availableModels and customModels custom", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-custom-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      availableModels: ["claude-available-test"], customModels: ["claude-custom-test"],
    }));
    expect(readClaudeModelCatalog({ HOME: home }).options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-available-test", label: "claude-available-test", custom: true },
      { id: "claude-custom-test", label: "claude-custom-test", custom: true },
    ]);
  });

  it("does not list settings.model as a Custom leftover", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-leftover-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }),
    );

    expect(readClaudeModelCatalog({ HOME: home })).toEqual(STATIC_CLAUDE_MODELS);
  });
});

describe("ClaudeDriver catalog", () => {
  it.each([false, true])("offers Haiku 5.5 after discovery (existing installation: %s)", async (existing) => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-haiku-"));
    scratchDirs.push(home);
    const instanceId = "claude-haiku-catalog";
    if (existing) {
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "existing-bot" }]));
      writeStartupModelCache(instanceId, {
        default: "claude-sonnet-5",
        options: [{ id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }],
      }, { build: "an earlier release" });
    }
    const instance = await ClaudeDriver.create({
      instanceId,
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: ClaudeDriver.defaultConfig(),
    });
    try {
      await instance.startupModelRefresh;
      const haiku = instance.models.options.filter((option) => option.id === "claude-haiku-5-5");
      expect(haiku).toEqual([{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 1_000_000 }]);
      expect(instance.models.options.some((option) => option.id === "claude-haiku-4-5")).toBe(true);
      expect(instance.models.default).toBe("claude-sonnet-5-5");
      expect(readStartupModelCache(instanceId)?.options).toContainEqual(haiku[0]);
    } finally {
      await instance.dispose();
      rmSync(join(DATA_DIR, "bots.json"), { force: true });
      rmSync(startupModelCachePath(instanceId)!, { force: true });
    }
  });

  it.skipIf(process.platform === "win32")("marks a model the installed CLI is too old for, and only then", async () => {
    const fable = "claude-fable-5-2";
    for (const [installed, marked] of [["2.1.320", true], ["2.1.321", false]] as const) {
      const home = mkdtempSync(join(tmpdir(), "omb-claude-cli-"));
      scratchDirs.push(home);
      const cli = join(home, "fake-claude");
      writeFileSync(cli, `#!/bin/sh\necho "${installed} (Claude Code)"\n`, { mode: 0o755 });
      const instance = await ClaudeDriver.create({
        instanceId: `claude-gate-${installed}`,
        displayName: "Claude",
        environment: { HOME: home },
        enabled: true,
        config: { ...ClaudeDriver.defaultConfig(), cli },
      });
      try {
        await instance.snapshot();
        const option = instance.models.options.find((candidate) => candidate.id === fable);
        expect(option?.needsCliUpdate).toBe(marked ? "2.1.321" : undefined);
        expect(instance.models.default).toBe("claude-sonnet-5-5");
      } finally {
        await instance.dispose();
      }
    }
  });

  it("loads extras when the instance is created", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-instance-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ customModels: ["local-glm"] }));
    const instance = await ClaudeDriver.create({
      instanceId: "claude-catalog",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: ClaudeDriver.defaultConfig(),
    });
    try {
      expect(instance.models.options.some((option) => option.id === "local-glm" && option.custom)).toBe(true);
      expect(instance.refreshModels).toEqual(expect.any(Function));
    } finally {
      await instance.dispose();
    }
  });
});

// The rows below mirror `ModelInfo` in @anthropic-ai/claude-agent-sdk@0.3.321 (sdk.d.ts): `value` is the model
// identifier, `resolvedModel` the canonical id an alias resolves to, `displayName` the human-readable name.
describe("mergeClaudeAccountModels", () => {
  it("adds models the account can run as custom rows, keeping the default", () => {
    const catalog = mergeClaudeAccountModels(STATIC_CLAUDE_MODELS, [
      { value: "claude-account-1", displayName: "Claude Account 1", description: "fixture" },
      { value: "claude-account-2", displayName: "", description: "" },
    ]);
    expect(catalog.options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-account-1", label: "Claude Account 1", custom: true },
      { id: "claude-account-2", label: "claude-account-2", custom: true },
    ]);
    expect(catalog.default).toBe(STATIC_CLAUDE_MODELS.default);
  });

  it("skips rows already listed, by id and by the canonical model an alias resolves to", () => {
    const catalog = mergeClaudeAccountModels(STATIC_CLAUDE_MODELS, [
      { value: "claude-sonnet-5-5", displayName: "Listed already", description: "" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "" },
    ]);
    expect(catalog.options.length).toBe(STATIC_CLAUDE_MODELS.options.length);
  });

  it("dedupes the answer itself, including an alias of a row it just added", () => {
    const catalog = mergeClaudeAccountModels(STATIC_CLAUDE_MODELS, [
      { value: "claude-account-1", displayName: "One", description: "" },
      { value: "claude-account-1", displayName: "Two", description: "" },
      { value: "latest", resolvedModel: "claude-account-1", displayName: "Latest", description: "" },
    ]);
    expect(catalog.options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-account-1", label: "One", custom: true },
    ]);
  });

  it("ignores unusable rows and leaves an empty answer alone", () => {
    expect(mergeClaudeAccountModels(STATIC_CLAUDE_MODELS, [])).toBe(STATIC_CLAUDE_MODELS);
    expect(mergeClaudeAccountModels(STATIC_CLAUDE_MODELS, [
      { value: "  ", displayName: "Blank", description: "" },
      { displayName: "No id", description: "" },
    ])).toBe(STATIC_CLAUDE_MODELS);
  });
});

describe("withClaudeAccountModels", () => {
  it("starts no engine where server reads are hardened or the box is small", async () => {
    const catalog = { default: "a", options: [{ id: "a", label: "a" }] };
    const missing = { cli: join(tmpdir(), "omb-no-such-claude"), env: { ...process.env } };
    await expect(withClaudeAccountModels(Promise.resolve(catalog), { ...missing, hardened: true })).resolves.toEqual({ catalog, rows: [] });
    await expect(withClaudeAccountModels(Promise.resolve(catalog), { ...missing, small: true })).resolves.toEqual({ catalog, rows: [] });
  });

  it("answers null rows when the account read cannot finish, separate from an empty answer", async () => {
    const catalog = { default: "a", options: [{ id: "a", label: "a" }] };
    await expect(
      withClaudeAccountModels(Promise.resolve(catalog), { cli: join(tmpdir(), "omb-no-such-claude"), env: { ...process.env, OPENMAUSBOT_READ_ACCOUNT_MODELS: "1" }, timeoutMs: 1_000 }),
    ).resolves.toEqual({ catalog, rows: null });
  });

  it("keeps the list it had and adds the local rows when the read fails", async () => {
    const local = { default: "a", options: [{ id: "a", label: "a" }, { id: "local-1", label: "Local 1" }] };
    const known = { default: "a", options: [{ id: "a", label: "a" }, { id: "claude-account-fable", label: "Claude Account Fable", custom: true }] };
    await expect(
      withClaudeAccountModels(Promise.resolve(local), { cli: join(tmpdir(), "omb-no-such-claude"), env: { ...process.env, OPENMAUSBOT_READ_ACCOUNT_MODELS: "1" }, timeoutMs: 1_000, fallback: () => known }),
    ).resolves.toEqual({ catalog: { default: "a", options: [{ id: "a", label: "a" }, { id: "local-1", label: "Local 1" }, { id: "claude-account-fable", label: "Claude Account Fable", custom: true }] }, rows: null });
  });
});

describe("the unconfirmed mark", () => {
  it("moves with the list when it is filtered", () => {
    const catalog = { default: "a", options: [{ id: "a", label: "a" }] };
    unconfirmedModelCatalog(catalog);
    writeStartupModelCache("unconfirmed-filtered", withOrgBlocks(catalog, new Set()), {});
    expect(readStartupModelCacheEntry("unconfirmed-filtered")?.checkedAt).toBe(0);
  });

  it("stays off a list a successful refresh confirmed while a failed one waited in the filter", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-overlap-"));
    scratchDirs.push(home);
    const plan = join(home, "plan");
    const release = join(home, "release");
    const shim = join(home, "claude");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ modelAccessCache: [] }));
    writeFileSync(plan, "fail");
    writeFileSync(shim, [
      "#!/usr/bin/env node",
      `import { existsSync, readFileSync } from "node:fs";`,
      `import { spawnSync } from "node:child_process";`,
      `if (readFileSync(${JSON.stringify(plan)}, "utf8").trim() === "fail") process.exit(3);`,
      `while (!existsSync(${JSON.stringify(release)})) await new Promise((resolve) => setTimeout(resolve, 5));`,
      `const result = spawnSync(process.execPath, [${JSON.stringify(FAKE_CLI)}, ...process.argv.slice(2)], { stdio: "inherit" });`,
      `process.exit(result.status ?? 1);`,
      "",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("OPENMAUSBOT_READ_ACCOUNT_MODELS", "1");
    vi.stubEnv("FAKE_CLAUDE_MODELS", JSON.stringify([
      { value: "claude-account-fable", resolvedModel: "claude-account-fable", displayName: "Claude Account Fable", description: "fixture" },
    ]));
    const instance = await ClaudeDriver.create({
      instanceId: "claude-overlapping-refresh",
      displayName: "Claude",
      environment: { HOME: home, USERPROFILE: home },
      enabled: true,
      config: { ...ClaudeDriver.defaultConfig(), cli: shim },
    });
    try {
      overlap.arm();
      const failed = instance.refreshModels!();
      await overlap.insideFilter;
      writeFileSync(plan, "wait");
      const succeeded = instance.refreshModels!();
      writeFileSync(release, "go");
      await succeeded;
      expect(instance.models.options.some((option) => option.id === "claude-account-fable")).toBe(true);
      expect(readStartupModelCacheEntry("claude-overlapping-refresh")?.checkedAt).toBeGreaterThan(0);
      overlap.release();
      await failed;
      expect(readStartupModelCacheEntry("claude-overlapping-refresh")?.checkedAt).toBeGreaterThan(0);
    } finally {
      overlap.release();
      await instance.dispose();
      rmSync(startupModelCachePath("claude-overlapping-refresh")!, { force: true });
    }
  });
});

describe("ClaudeDriver account model catalog", () => {
  it("lists models the signed-in account can run, skipping aliases of listed models", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-account-models-"));
    scratchDirs.push(home);
    vi.stubEnv("OPENMAUSBOT_READ_ACCOUNT_MODELS", "1");
    vi.stubEnv("FAKE_CLAUDE_MODELS", JSON.stringify([
      { value: "claude-account-fable", resolvedModel: "claude-account-fable", displayName: "Claude Account Fable", description: "fixture" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "alias of a listed model" },
    ]));
    const instance = await ClaudeDriver.create({
      instanceId: "claude-account-models",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: { ...ClaudeDriver.defaultConfig(), cli: FAKE_CLI },
    });
    try {
      expect(instance.refreshModels).toEqual(expect.any(Function));
      await instance.refreshModels!();
      const option = instance.models.options.find((candidate) => candidate.id === "claude-account-fable");
      expect(option).toEqual({ id: "claude-account-fable", label: "Claude Account Fable", custom: true });
      expect(instance.models.options.some((candidate) => candidate.id === "sonnet")).toBe(false);
      expect(instance.models.default).toBe(STATIC_CLAUDE_MODELS.default);
    } finally {
      await instance.dispose();
    }
  });

  it("keeps the list it had when the account read fails, and saves it unconfirmed", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-models-failed-read-"));
    scratchDirs.push(home);
    vi.stubEnv("OPENMAUSBOT_READ_ACCOUNT_MODELS", "1");
    const instance = await ClaudeDriver.create({
      instanceId: "claude-models-failed-read",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: { ...ClaudeDriver.defaultConfig(), cli: join(tmpdir(), "omb-no-such-claude") },
    });
    try {
      await instance.startupModelRefresh;
      const before = instance.models;
      await instance.refreshModels!();
      expect(instance.models).toEqual(before);
      expect(readStartupModelCacheEntry("claude-models-failed-read")?.checkedAt).toBe(0);
    } finally {
      await instance.dispose();
    }
  });

  it("keeps the rows the saved list had when the first read after a restart fails", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-models-restart-"));
    scratchDirs.push(home);
    vi.stubEnv("OPENMAUSBOT_READ_ACCOUNT_MODELS", "1");
    vi.stubEnv("FAKE_CLAUDE_MODELS", JSON.stringify([
      { value: "claude-account-fable", resolvedModel: "claude-account-fable", displayName: "Claude Account Fable", description: "fixture" },
    ]));
    const instance = await ClaudeDriver.create({
      instanceId: "claude-models-restart",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: { ...ClaudeDriver.defaultConfig(), cli: FAKE_CLI },
    });
    try {
      await instance.refreshModels!();
      expect(instance.models.options.some((option) => option.id === "claude-account-fable")).toBe(true);
    } finally {
      await instance.dispose();
    }
    const restarted = await ClaudeDriver.create({
      instanceId: "claude-models-restart",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: { ...ClaudeDriver.defaultConfig(), cli: join(tmpdir(), "omb-no-such-claude") },
    });
    try {
      await restarted.startupModelRefresh;
      expect(restarted.models.options.some((option) => option.id === "claude-account-fable")).toBe(true);
    } finally {
      await restarted.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("follows the account's later answers: an empty one removes its models, a failed read keeps them", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-models-flip-"));
    scratchDirs.push(home);
    const answers = join(home, "models.json");
    const shim = join(home, "fake-claude.sh");
    writeFileSync(shim, [
      "#!/bin/sh",
      `rows="$(cat ${JSON.stringify(answers)})"`,
      `[ "$rows" = "EXIT" ] && exit 3`,
      `FAKE_CLAUDE_MODELS="$rows" exec ${JSON.stringify(FAKE_CLI)} "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    const fable = { value: "claude-account-fable", resolvedModel: "claude-account-fable", displayName: "Claude Account Fable", description: "fixture" };
    writeFileSync(answers, JSON.stringify([fable]));
    vi.stubEnv("OPENMAUSBOT_READ_ACCOUNT_MODELS", "1");
    const instance = await ClaudeDriver.create({
      instanceId: "claude-models-flip",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: { ...ClaudeDriver.defaultConfig(), cli: shim },
    });
    try {
      await instance.startupModelRefresh;
      const listed = () => instance.models.options.some((option) => option.id === "claude-account-fable");
      await instance.refreshModels!();
      expect(listed()).toBe(true);
      writeFileSync(answers, "[]");
      await instance.refreshModels!();
      expect(listed()).toBe(false);
      writeFileSync(answers, JSON.stringify([fable]));
      await instance.refreshModels!();
      expect(listed()).toBe(true);
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ customModels: ["claude-local-glm"] }));
      writeFileSync(answers, "EXIT");
      await instance.refreshModels!();
      expect(listed()).toBe(true);
      expect(instance.models.options.some((option) => option.id === "claude-local-glm")).toBe(true);
      expect(readStartupModelCacheEntry("claude-models-flip")?.checkedAt).toBe(0);
    } finally {
      await instance.dispose();
    }
  });
});
