import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { ClaudeDriver } from "./claude.ts";
import { readClaudePlanUsage } from "./claude-sign-in.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const dir = mkdtempSync(join(tmpdir(), "omb-claude-plan-usage-"));
afterAll(() => removeTempDir(dir));
afterEach(() => { vi.unstubAllEnvs(); });

/** What the Agent SDK's `get_usage` answers for a claude.ai subscriber. */
const REPLY = {
  session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 25, resets_at: "2026-12-17T20:00:00.000Z" }, seven_day: { utilization: 40, resets_at: null } },
  behaviors: null,
};

async function withClaude<T>(name: string, config: Record<string, unknown>, environment: Record<string, string>, use: (read: () => Promise<unknown>) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(dir, `${name}-`));
  const instance = await ClaudeDriver.create({
    instanceId: name, displayName: "Claude", enabled: true, environment: { HOME: home, ...environment },
    config: { ...ClaudeDriver.defaultConfig(), cli: FAKE_CLI, ...config },
  });
  try {
    expect(instance.readPlanUsage).toEqual(expect.any(Function));
    return await use(instance.readPlanUsage!);
  } finally {
    await instance.dispose();
  }
}

const requests = (log: string) => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { request: Record<string, unknown>; apiKey: string | null }) : [];

describe.skipIf(process.platform === "win32")("Claude's plan usage, read through the Agent SDK", () => {
  it("asks the CLI's get_usage for its own sign-in, with no transcript scan and no API key", async () => {
    const log = join(dir, "asked.jsonl");
    vi.stubEnv("FAKE_CLAUDE_PLAN_USAGE", JSON.stringify(REPLY));
    vi.stubEnv("FAKE_CLAUDE_PLAN_USAGE_LOG", log);
    const reading = await withClaude("signed-in", {}, { ANTHROPIC_API_KEY: "sk-ant-fixture" }, (read) => read());
    expect(reading).toEqual(REPLY);
    expect(requests(log)).toEqual([{ request: { subtype: "get_usage", skip_behaviors: true }, apiKey: null }]);
  });

  it("reads nothing from a CLI that refuses get_usage, and fails on one that dies answering it", async () => {
    expect(await withClaude("old-cli", {}, {}, (read) => read())).toBeNull();
    vi.stubEnv("FAKE_CLAUDE_PLAN_USAGE", "exit");
    await expect(withClaude("dying-cli", {}, {}, (read) => read())).rejects.toThrow();
  });

  it("starts no CLI for an account that runs on its API key", async () => {
    const log = join(dir, "api-key.jsonl");
    vi.stubEnv("FAKE_CLAUDE_PLAN_USAGE", JSON.stringify(REPLY));
    vi.stubEnv("FAKE_CLAUDE_PLAN_USAGE_LOG", log);
    expect(await withClaude("api-key", { requireApiKey: true }, { ANTHROPIC_API_KEY: "sk-ant-fixture" }, (read) => read())).toBeNull();
    expect(requests(log)).toEqual([]);
  });

  it("starts no second engine on a small box or a hardened server", async () => {
    const log = join(dir, "gated.jsonl");
    vi.stubEnv("FAKE_CLAUDE_PLAN_USAGE", JSON.stringify(REPLY));
    vi.stubEnv("FAKE_CLAUDE_PLAN_USAGE_LOG", log);
    expect(await readClaudePlanUsage({ cli: FAKE_CLI, env: { ...process.env }, small: true })).toBeNull();
    expect(await readClaudePlanUsage({ cli: FAKE_CLI, env: { ...process.env }, small: false, hardened: true })).toBeNull();
    expect(await readClaudePlanUsage({ cli: FAKE_CLI, env: { ...process.env }, small: false })).toEqual(REPLY);
    expect(requests(log)).toHaveLength(1);
  });
});
