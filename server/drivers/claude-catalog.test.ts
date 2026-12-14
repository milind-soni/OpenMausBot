import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { readStartupModelCache, startupModelCachePath, writeStartupModelCache } from "../startup-model-catalog.ts";
import { ClaudeDriver, readClaudeModelCatalog, STATIC_CLAUDE_MODELS } from "./claude.ts";
import { claudeAccountFingerprint } from "./claude-account-catalog.ts";

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const accountCatalogFile = (org: string, account: string) =>
  `${org}-${createHash("sha256").update(account).digest("hex").slice(0, 12)}-cc.json`;

function writeAccountCatalog(
  configDir: string,
  fileName: string,
  models: unknown[],
  fetchedAt = 1_700_000_000_000,
  overrides: Record<string, unknown> = {},
) {
  const folder = join(configDir, "cache", "model-catalog");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, fileName), JSON.stringify({
    version: 2,
    fetchedAt,
    catalog: { surface: "cc", config: { models } },
    ...overrides,
  }));
}

function scratchHome(prefix: string): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(home);
  return home;
}

describe("readClaudeModelCatalog", () => {
  it("returns the official models when settings are missing", () => {
    expect(readClaudeModelCatalog({ HOME: join(tmpdir(), "omb-claude-missing-home") })).toEqual(STATIC_CLAUDE_MODELS);
    expect(STATIC_CLAUDE_MODELS.options).toEqual(expect.arrayContaining([
      { id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000 },
      { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
      { id: "claude-fable-5", label: "Claude Fable 5" },
    ]));
    const ids = STATIC_CLAUDE_MODELS.options.map((option) => option.id);
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-opus-5-5")]).toEqual({
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      contextWindow: 1_000_000,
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
    expect(STATIC_CLAUDE_MODELS.options.find((option) => option.id === "claude-opus-4-8")).toEqual({ id: "claude-opus-4-8", label: "Claude Opus 4.8" });
    expect(STATIC_CLAUDE_MODELS.options.find((option) => option.id === "claude-sonnet-4-6")).toEqual({ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" });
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

  it("lists models only the signed-in account's catalog offers, beside the built-in list", () => {
    const home = scratchHome("omb-claude-account-");
    const org = "11111111-2222-3333-4444-555555555555";
    const account = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { organizationUuid: org, accountUuid: account },
    }));
    writeAccountCatalog(join(home, ".claude"), accountCatalogFile(org, account), [
      { id: "claude-sonnet-5-5", name: "Sonnet 5.5", short_name: "Sonnet", section: "main" },
      {
        id: "claude-mythos-9-1",
        name: "Mythos 9.1",
        short_name: "Mythos",
        section: "main",
        runtime: { max_input_tokens: 1_000_000 },
      },
      { id: "claude-opus-3-9", short_name: "Opus 3.9", section: "overflow" },
    ]);

    const catalog = readClaudeModelCatalog({ HOME: home });
    expect(catalog.default).toBe(STATIC_CLAUDE_MODELS.default);
    expect(catalog.options.slice(0, STATIC_CLAUDE_MODELS.options.length)).toEqual(STATIC_CLAUDE_MODELS.options);
    expect(catalog.options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-mythos-9-1", label: "Mythos 9.1", contextWindow: 1_000_000 },
      { id: "claude-opus-3-9", label: "Opus 3.9" },
    ]);
  });

  it("never lists another account's catalog, signed in or not", () => {
    const models = [{ id: "claude-mythos-9-1", name: "Mythos 9.1", section: "main" }];
    const signedIn = scratchHome("omb-claude-other-account-");
    const org = "11111111-2222-3333-4444-555555555555";
    writeFileSync(join(signedIn, ".claude.json"), JSON.stringify({
      oauthAccount: { organizationUuid: org, accountUuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
    }));
    writeAccountCatalog(join(signedIn, ".claude"), accountCatalogFile(org, "ffffffff-0000-1111-2222-333333333333"), models);
    writeAccountCatalog(join(signedIn, ".claude"), accountCatalogFile("99999999-8888-7777-6666-555555555555", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), models);
    expect(readClaudeModelCatalog({ HOME: signedIn })).toEqual(STATIC_CLAUDE_MODELS);

    const signedOut = scratchHome("omb-claude-signed-out-");
    writeAccountCatalog(join(signedOut, ".claude"), accountCatalogFile(org, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), models);
    expect(readClaudeModelCatalog({ HOME: signedOut })).toEqual(STATIC_CLAUDE_MODELS);
  });

  it("fingerprints the signed-in account for the startup cache, and nobody when signed out", () => {
    const home = scratchHome("omb-claude-fingerprint-");
    const org = "11111111-2222-3333-4444-555555555555";
    const account = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const configDir = join(home, ".claude");
    expect(claudeAccountFingerprint({ HOME: home }, configDir)).toBeNull();
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { organizationUuid: org, accountUuid: account },
    }));
    const fingerprint = claudeAccountFingerprint({ HOME: home }, configDir);
    expect(fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(fingerprint).not.toContain(account);
    expect(claudeAccountFingerprint({ HOME: home }, configDir)).toBe(fingerprint);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { organizationUuid: org, accountUuid: "ffffffff-0000-1111-2222-333333333333" },
    }));
    expect(claudeAccountFingerprint({ HOME: home }, configDir)).not.toBe(fingerprint);
  });

  it("reads the account catalog from CLAUDE_CONFIG_DIR, newest first for an organization", () => {
    const home = scratchHome("omb-claude-config-dir-");
    const configDir = join(home, "claude-account");
    const org = "11111111-2222-3333-4444-555555555555";
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: org } }));
    writeAccountCatalog(configDir, `${org}-aaaaaaaaaaaa-cc.json`, [
      { id: "claude-mythos-9-0", name: "Mythos 9.0", section: "main" },
    ], 1_700_000_000_000);
    writeAccountCatalog(configDir, `${org}-bbbbbbbbbbbb-cc.json`, [
      { id: "claude-mythos-9-1", name: "Mythos 9.1", section: "main" },
    ], 1_700_000_100_000);

    const catalog = readClaudeModelCatalog({ HOME: home, CLAUDE_CONFIG_DIR: configDir });
    expect(catalog.options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-mythos-9-1", label: "Mythos 9.1" },
    ]);
  });

  it("ignores a catalog it cannot read and entries that are not account models", () => {
    const home = scratchHome("omb-claude-bad-catalog-");
    const org = "11111111-2222-3333-4444-555555555555";
    const account = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { organizationUuid: org, accountUuid: account },
    }));
    const fileName = accountCatalogFile(org, account);
    writeAccountCatalog(join(home, ".claude"), fileName, [
      { id: "claude-mythos-9-1", name: "Mythos 9.1", section: "main" },
    ], 1_700_000_000_000, { version: 3 });
    expect(readClaudeModelCatalog({ HOME: home })).toEqual(STATIC_CLAUDE_MODELS);

    writeAccountCatalog(join(home, ".claude"), fileName, [
      { id: "opus", name: "Opus", section: "main" },
      { id: "not-a-claude-model", name: "Other", section: "main" },
      { id: "claude-hidden-9", name: "Hidden", section: "main", disabled: true },
      { id: "claude-mythos-9-1", name: "Mythos 9.1", section: "main" },
      { id: "claude-mythos-9-1", name: "Mythos again", section: "main" },
    ]);
    const catalog = readClaudeModelCatalog({ HOME: home });
    expect(catalog.options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-mythos-9-1", label: "Mythos 9.1" },
    ]);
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
