import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { CodexDriver } from "./codex.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");
const dir = mkdtempSync(join(tmpdir(), "omb-codex-plan-usage-"));
afterAll(() => removeTempDir(dir));

const LIMITS = { rateLimits: { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: null, planType: "plus" }, rateLimitsByLimitId: null };

async function readWith(name: string, config: Record<string, unknown>): Promise<{ reading: unknown; methods: string[] }> {
  chmodSync(FAKE_CLI, 0o755);
  const home = mkdtempSync(join(dir, `${name}-`));
  mkdirSync(join(home, ".codex"));
  const dump = join(home, "calls.json");
  const instance = await CodexDriver.create({
    instanceId: name, displayName: "Codex", enabled: true,
    environment: { HOME: home, USERPROFILE: home, FAKE_CODEX_RATE_LIMITS: JSON.stringify(LIMITS), FAKE_CODEX_DUMP: dump, OPENAI_API_KEY: "sk-fixture" },
    config: { ...CodexDriver.defaultConfig(), cli: FAKE_CLI, ...config },
  });
  try {
    const reading = await instance.readPlanUsage!();
    const calls = existsSync(dump) ? (JSON.parse(readFileSync(dump, "utf8")) as { calls: Array<{ method: string }> }).calls : [];
    return { reading, methods: calls.map((call) => call.method) };
  } finally {
    await instance.dispose();
  }
}

describe.skipIf(process.platform === "win32")("Codex's plan usage, read through codex app-server", () => {
  it("asks the app-server for the signed-in account's rate limits", async () => {
    const { reading, methods } = await readWith("codex-own", {});
    expect(reading).toEqual(LIMITS);
    expect(methods).toContain("account/rateLimits/read");
  });

  it("reads nothing for a ChatGPT plan signed in through the browser, which has no Codex login of its own", async () => {
    const { reading, methods } = await readWith("codex-plan", { authMode: "chatgpt-plan" });
    expect(reading).toBeNull();
    expect(methods).not.toContain("account/rateLimits/read");
  });
});
