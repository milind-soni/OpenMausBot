import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { COMMAND_ALLOWLIST_DRIVERS, commandAllowlistResponse } from "./approval-command-allowlist.ts";
import type { BotRecord } from "./store.ts";

const temps: string[] = [];

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-allowlist-resp-"));
  temps.push(dir);
  return dir;
}

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    name: "Alpha",
    threadId: "thread-1",
    modelSelection: { instanceId: "inst-1", model: "claude-sonnet" },
    ...overrides,
  } as BotRecord;
}

describe("commandAllowlistResponse", () => {
  it("reports support by driver kind and prefers the task cwd over bot or fallback cwd", () => {
    const dataDir = tempDir();
    const taskCwd = join(dataDir, "task-dir");
    mkdirSync(taskCwd);
    const rules = [{ id: "r1", command: "pnpm test", cwd: realpathSync(taskCwd), providerInstanceId: "inst-1" }];

    const supported = commandAllowlistResponse(makeBot({ cwd: join(dataDir, "bot-dir") }), {
      registry: { get: () => ({ driverKind: "claudeAgent" } as never) },
      store: { taskByThread: () => ({ cwd: taskCwd } as never) },
      dataDir,
      allowlist: { list: () => rules },
    });

    expect(COMMAND_ALLOWLIST_DRIVERS.has("claudeAgent")).toBe(true);
    expect(supported).toEqual({
      rules,
      supported: true,
      context: {
        providerInstanceId: "inst-1",
        cwd: realpathSync(taskCwd),
      },
    });

    const unsupported = commandAllowlistResponse(makeBot(), {
      registry: { get: () => ({ driverKind: "openai-compat" } as never) },
      store: { taskByThread: () => undefined },
      dataDir,
      allowlist: { list: () => [] },
    });

    expect(unsupported).toEqual({
      rules: [],
      supported: false,
      context: {
        providerInstanceId: "inst-1",
        cwd: join(realpathSync(dataDir), "task-workspaces", "bot-1", "thread-1"),
      },
    });
  });
});
