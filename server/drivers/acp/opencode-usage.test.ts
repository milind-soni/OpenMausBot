import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import { createOpenCodeDriver } from "./opencode-go.ts";
import { readOpenCodeGoUsage } from "./opencode-usage.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-opencode-usage-cli.ts");
const dir = mkdtempSync(join(tmpdir(), "omb-opencode-usage-"));
afterAll(() => removeTempDir(dir));

const REPLY = {
  location: { directory: "/tmp" },
  data: {
    workspace: { id: "wrk_fixture", name: "Default" },
    go: {
      rolling: { percent: 8, limited: false, resetsAt: 1_797_593_811_000 },
      weekly: { percent: 23, limited: false, resetsAt: 1_797_811_200_000 },
      monthly: { percent: 11, limited: false, resetsAt: 1_799_976_712_000 },
    },
    budgets: [],
  },
};
const argsLog = (path: string) => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as { args: string[]; env: Record<string, string> } : null;

describe.skipIf(process.platform === "win32")("OpenCode Go usage, read through the OpenCode CLI", () => {
  chmodSync(FAKE_CLI, 0o755);

  it("asks opencode api --standalone for the usage limits without fetching models", async () => {
    const log = join(dir, "args.json");
    const reading = await readOpenCodeGoUsage(FAKE_CLI, { ...process.env, HOME: dir, FAKE_OPENCODE_USAGE_ARGS: log, FAKE_OPENCODE_USAGE_JSON: JSON.stringify(REPLY) });
    expect(reading).toEqual(REPLY);
    expect(argsLog(log)).toEqual({
      args: ["api", "--standalone", "GET", "/api/experimental/usage/limits"],
      env: { OPENCODE_DISABLE_MODELS_FETCH: "1", HOME: dir },
    });
  });

  it("returns nothing for a CLI without the usage route and rejects a failed or unreadable read", async () => {
    expect(await readOpenCodeGoUsage(FAKE_CLI, { ...process.env, FAKE_OPENCODE_USAGE_MODE: "unsupported" })).toBeNull();
    await expect(readOpenCodeGoUsage(FAKE_CLI, { ...process.env, FAKE_OPENCODE_USAGE_MODE: "fail" })).rejects.toThrow("usage read failed");
    await expect(readOpenCodeGoUsage(FAKE_CLI, { ...process.env, FAKE_OPENCODE_USAGE_MODE: "bad-json" })).rejects.toThrow("unreadable");
  });

  it("attaches the CLI reading to an OpenCode driver instance", async () => {
    const driver = createOpenCodeDriver(async () => ({ default: "opencode-go/minimax-m3", options: [{ id: "opencode-go/minimax-m3", label: "Go · MiniMax M3" }] }));
    const instance = await driver.create({
      instanceId: "opencode-usage", displayName: "OpenCode", enabled: true, environment: { HOME: dir, FAKE_OPENCODE_USAGE_JSON: JSON.stringify(REPLY) },
      config: { ...driver.defaultConfig(), cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect(await instance.readPlanUsage?.()).toEqual(REPLY);
    } finally {
      await instance.dispose();
    }
  });

  it("turns off OpenCode's built-in automations during usage reads on OpenCode 2+", async () => {
    const log = join(dir, "args-v2.json");
    const env: Record<string, string> = {
      HOME: dir,
      FAKE_OPENCODE_USAGE_ARGS: log,
      FAKE_OPENCODE_USAGE_JSON: JSON.stringify(REPLY),
      FAKE_OPENCODE_USAGE_VERSION: "opencode v2.6.4",
    };
    const driver = createOpenCodeDriver(async () => ({ default: "opencode-go/minimax-m3", options: [{ id: "opencode-go/minimax-m3", label: "Go · MiniMax M3" }] }));
    const instance = await driver.create({
      instanceId: "opencode-usage-v2", displayName: "OpenCode", enabled: true, environment: env,
      config: { ...driver.defaultConfig(), cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect(await instance.readPlanUsage?.()).toEqual(REPLY);
      expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
      expect(JSON.parse(argsLog(log)!.env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false });
    } finally {
      await instance.dispose();
    }
  });
});
