import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { DATA_DIR } from "../../config.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { readStartupModelCache, writeStartupModelCache } from "../../startup-model-catalog.ts";
import { DroidAgentDriver } from "./droid.ts";

const FAKE_CLI = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));

describe("droid model list at start", () => {
  it("reads ~/.factory/settings.json again instead of a saved list from earlier today", async () => {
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
      environment: { HOME: home, USERPROFILE: home },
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
      environment: { HOME: home, USERPROFILE: home },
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
