import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { botBox } from "../../bot-box/box.ts";
import { detectBox } from "../../bot-box/detect.ts";
import { HermesAgentDriver } from "./hermes.ts";

const env = { ...process.env, OMB_BOT_BOX: "1" };
const detected = detectBox({ env });
const available = Boolean(process.getuid?.()) && detected.box === "bwrap";
const required = process.env.OMB_HERMES_REQUIRE_REAL_BOX_TEST === "1";

describe.skipIf(!available && !required)("existing Hermes profile with a real bot box", () => {
  it("rejects a valid profile under /tmp before ACP launch, without creating a replacement", async () => {
    expect(available, `Requires a non-root Linux user and working bubblewrap (${detected.reason ?? "check uid"}).`).toBe(true);
    const fixture = mkdtempSync("/tmp/omb-hermes-existing-box-");
    const home = join(fixture, "home");
    const dataDir = join(home, ".openmausbot");
    const profile = join(fixture, "existing");
    const replacement = join(home, "replacement");
    const acpStarted = join(home, "acp-started");
    const cli = join(home, "hermes");
    const config = "model: fixture-model\n";
    try {
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(profile);
      writeFileSync(join(profile, "config.yaml"), config);
      writeFileSync(cli, '#!/bin/sh\nprintf started > "$HOME/acp-started"\n', { mode: 0o700 });
      await botBox.start({ dataDir, home, port: 18799, denyEnv: new Set(), env, log: () => {} });
      expect(botBox.enabled()).toBe(true);
      expect(botBox.report().box).toBe("bwrap");
      await expect(HermesAgentDriver.create({
        instanceId: "hermes-existing-box",
        displayName: "Existing Hermes",
        enabled: true,
        environment: { HOME: home, HERMES_HOME: replacement },
        config: { cli, profileHome: profile, fullAuto: false },
      })).rejects.toThrow(/path private to the bot box/);
      expect(botBox.report().boxed).toBe(0);
      expect(existsSync(acpStarted)).toBe(false);
      expect(existsSync(replacement)).toBe(false);
      expect(readFileSync(join(profile, "config.yaml"), "utf8")).toBe(config);
    } finally {
      await botBox.stop();
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
