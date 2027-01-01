import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { DATA_DIR } from "../../config.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { droidFixture } from "../../testing/droid-fixture.ts";
import { encodeInjectId } from "../local-inject.ts";
import { readStartupModelCache, writeStartupModelCache } from "../../startup-model-catalog.ts";
import { DroidAgentDriver } from "./droid.ts";

const FAKE_CLI = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));

describe("Droid subscription discovery", () => {
  const chatgpt = "custom:chatgpt/gpt-6.3-astra";
  const copilot = "custom:github-copilot/sonnet";
  const byok = "custom:openmausbot-omlx-qwen";
  const local = encodeInjectId("omlx", "qwen");
  const option = (value: string, ...efforts: unknown[]) => ({
    value, name: value, _meta: { factory: { supportedReasoningEfforts: efforts } },
  });

  it("keeps more than 128 models, reads inline efforts in one session and merges settings without duplicates", async () => {
    const models = [
      option("first", "high", "xhigh"), { value: "legacy" },
      ...Array.from({ length: 129 }, (_, index) => option("new-" + index, "low", "max")),
      { name: "ChatGPT", options: [option(chatgpt, "low", "medium", "high", "xhigh", "max"), option(chatgpt, "max")] },
      option(copilot, "medium", "medium", null, 1, "bad\nvalue", "\u202Ebad", "xhigh"),
      option(byok), option(local),
    ];
    const fixture = await droidFixture({
      apiKey: "fixture", models,
      settings: {
        modelFavorites: [copilot, chatgpt], modelProviderChoices: { first: chatgpt },
        customModels: [{ id: chatgpt, displayName: "My subscription" }, { id: chatgpt }, { id: byok }, { id: local }],
      },
    });
    try {
      const { options, default: selected } = fixture.instance.models;
      expect(selected).toBe(chatgpt);
      const ids = options.map((item) => item.id);
      expect(ids).toHaveLength(134);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).not.toContain(byok);
      expect(ids).not.toContain(local);
      expect(ids.slice(0, 2)).toEqual([copilot, chatgpt]);
      expect(options[0].custom).toBeUndefined();
      expect(options[0].variants).toEqual([{ id: "medium", label: "Medium" }, { id: "xhigh", label: "Extra high" }]);
      expect(options[1]).toMatchObject({ label: "My subscription", provider: "ChatGPT", custom: true });
      const efforts = (id: string) => options.find((item) => item.id === id)?.variants?.map((variant) => variant.id);
      expect(efforts(chatgpt)).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(efforts("new-128")).toEqual(["low", "max"]);
      expect(efforts("first")).toEqual(["high", "xhigh"]);
      expect(efforts("legacy")).toEqual(["low", "xhigh"]);
      expect(fixture.calls("session/new")).toHaveLength(1);
      expect(fixture.calls("session/set_config_option")).toEqual([]);
      expect(fixture.calls("session/set_model")).toEqual([]);
      expect(fixture.calls("authenticate")).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  });

  it("distinguishes an explicit empty effort list and singleton none from missing older metadata, and trims duplicates", async () => {
    const fixture = await droidFixture({
      apiKey: "fixture",
      models: [
        option("first"),
        option("non-reasoner", " none ", "none"),
        option("filtered-non-reasoner", "none", "bad\nvalue", "\u202Ebad"),
        option("upper-none", "None"),
        option("trimmed", " low ", "low", "", "xhigh"),
        option("with-none", "none", "low", "high"),
        { value: "legacy" },
      ],
    });
    try {
      const byId = new Map(fixture.instance.models.options.map((model) => [model.id, model.variants]));
      expect(byId.get("first")).toEqual([]);
      expect(byId.get("non-reasoner")).toEqual([]);
      expect(byId.get("filtered-non-reasoner")).toEqual([]);
      expect(byId.get("upper-none")).toEqual([]);
      expect(byId.get("trimmed")).toEqual([{ id: "low", label: "Low" }, { id: "xhigh", label: "Extra high" }]);
      expect(byId.get("with-none")?.map((variant) => variant.id)).toEqual(["none", "low", "high"]);
      expect(byId.get("legacy")?.map((variant) => variant.id)).toEqual(["low", "xhigh"]);
    } finally {
      await fixture.dispose();
    }
  });

  it("collapses a legacy current model whose session reasoning_effort only offers None", async () => {
    const fixture = await droidFixture({
      apiKey: "fixture",
      profile: "legacy-none-effort",
      models: [{ value: "first", name: "First" }, { value: "second", name: "Second" }],
    });
    try {
      const first = fixture.instance.models.options.find((model) => model.id === "first");
      expect(first?.variants).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  });

  it("keeps the CLI default when settings lack favorites and custom models, and ignores malformed modelProviderChoices", async () => {
    const fixture = await droidFixture({
      apiKey: "fixture",
      models: [option("first"), option("second")],
      settings: { modelProviderChoices: { first: 42, toString: "second", legacy: "  " } },
    });
    try {
      expect(fixture.instance.models.default).toBe("first");
    } finally {
      await fixture.dispose();
    }
  });

  it.each([
    { configured: "first", choice: copilot, expected: copilot },
    { configured: "outside", choice: chatgpt, expected: chatgpt },
    { configured: "legacy", choice: "unavailable", expected: "legacy" },
    { configured: "first", choice: byok, expected: "first" },
    { configured: undefined, choice: chatgpt, expected: chatgpt },
    { configured: undefined, choice: "unavailable", expected: "legacy" },
  ])("resolves $configured through $choice only if it is offered", async ({ configured, choice, expected }) => {
    const fixture = await droidFixture({
      apiKey: "fixture", models: [option(chatgpt), option(copilot), option(byok)],
      settings: {
        sessionDefaultSettings: { model: configured }, modelFavorites: ["legacy"],
        modelProviderChoices: { [configured ?? "legacy"]: choice },
      },
    });
    try {
      expect(fixture.instance.models.default).toBe(expected);
    } finally {
      await fixture.dispose();
    }
  });
});

describe("droid model list at start", () => {
  it("reads ~/.factory/settings.json again when it changed after the saved list", async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "bot-1" }]));
    const instanceId = "droid-stale-cache";
    // Saved by an earlier start this same build, a minute ago: before the person added a custom model.
    writeStartupModelCache(instanceId, DroidAgentDriver.models, { checkedAt: Date.now() - 60_000 });

    const home = mkdtempSync(join(tmpdir(), "omb-droid-cache-"));
    mkdirSync(join(home, ".factory"), { recursive: true });
    writeFileSync(
      join(home, ".factory", "settings.json"),
      JSON.stringify({ customModels: [{ id: "custom:opus-5-5", model: "claude-opus-5-5", displayName: "Opus 5.5" }] }),
    );
    const instance = await DroidAgentDriver.create({
      instanceId,
      displayName: undefined,
      environment: { HOME: home, USERPROFILE: home, FACTORY_HOME_OVERRIDE: home },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.startupModelRefresh;
      expect(instance.models.options[0]).toEqual({ id: "custom:opus-5-5", label: "Opus 5.5", custom: true });
      expect(readStartupModelCache(instanceId)?.options.some((o) => o.id === "custom:opus-5-5")).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(home);
    }
  });

  it("uses the saved list when ~/.factory/settings.json has not changed since", async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "bot-1" }]));
    const instanceId = "droid-unchanged-settings";
    const saved = { id: "custom:saved", label: "Saved", custom: true as const };
    const checkedAt = Date.now() - 60_000;
    writeStartupModelCache(instanceId, { ...DroidAgentDriver.models, options: [saved, ...DroidAgentDriver.models.options] }, { checkedAt });

    const home = mkdtempSync(join(tmpdir(), "omb-droid-unchanged-"));
    mkdirSync(join(home, ".factory"), { recursive: true });
    const settings = join(home, ".factory", "settings.json");
    writeFileSync(settings, JSON.stringify({ customModels: [{ id: "custom:opus-5-5", model: "claude-opus-5-5", displayName: "Opus 5.5" }] }));
    // Last edited before the list was saved.
    const before = new Date(checkedAt - 60_000);
    utimesSync(settings, before, before);
    const instance = await DroidAgentDriver.create({
      instanceId,
      displayName: undefined,
      environment: { HOME: home, USERPROFILE: home, FACTORY_HOME_OVERRIDE: home },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.startupModelRefresh;
      expect(instance.models.options[0]).toEqual(saved);
    } finally {
      await instance.dispose();
      await removeTempDir(home);
    }
  });

  it("keeps the saved list when ~/.factory/settings.json can't be parsed", async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "bot-1" }]));
    const instanceId = "droid-malformed-settings";
    const custom = { id: "custom:opus-5-5", label: "Opus 5.5", custom: true as const };
    writeStartupModelCache(instanceId, { ...DroidAgentDriver.models, options: [custom, ...DroidAgentDriver.models.options] }, { checkedAt: Date.now() - 60_000 });

    const home = mkdtempSync(join(tmpdir(), "omb-droid-malformed-"));
    mkdirSync(join(home, ".factory"), { recursive: true });
    // Half-saved while the person is editing it.
    writeFileSync(join(home, ".factory", "settings.json"), '{ "customModels": [');
    const instance = await DroidAgentDriver.create({
      instanceId,
      displayName: undefined,
      environment: { HOME: home, USERPROFILE: home, FACTORY_HOME_OVERRIDE: home },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.startupModelRefresh;
      expect(instance.models.options[0]).toEqual(custom);
      expect(readStartupModelCache(instanceId)?.options[0]).toEqual(custom);
    } finally {
      await instance.dispose();
      await removeTempDir(home);
    }
  });
});
