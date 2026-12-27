import { expect, it } from "vitest";

import { botLimitRefusal, workspaceBotLimit } from "./bot-limit.ts";
import { cloudHomeConfigured } from "./cloud-home.ts";
import { hostedWorkspaceConfigured } from "./enterprise.ts";
import { threadEventLogMaxBytes, type AppConfig } from "./config.ts";
import { DEFAULT_THREAD_EVENT_LOG_MAX_BYTES, threadLogCapOrDefault } from "./thread-log-rotation.ts";

it("a workspace at its bot limit says the limit and what to do about it", () => {
  expect(botLimitRefusal(100)).toMatch(/already has 100 bots.*To add another, delete a bot you no longer need, or create the new bots in another workspace\.$/);
});

it("names the setting that raises the limit only where an operator can set it, and not at the ceiling", () => {
  expect(botLimitRefusal(100, true)).toMatch(/in another workspace\. The server's operator can raise the limit with OMB_MAX_WORKSPACE_BOTS\.$/);
  expect(botLimitRefusal(9_999, true).length, "the SDK repeats one line of at most 300 characters").toBeLessThanOrEqual(300);
  expect(botLimitRefusal(10_000, true)).not.toContain("OMB_MAX_WORKSPACE_BOTS");
});

it("a self-hosted server raises the workspace bot limit with OMB_MAX_WORKSPACE_BOTS, up to the ceiling", () => {
  const limit = (value: string) => workspaceBotLimit({ OMB_MAX_WORKSPACE_BOTS: value }, true);
  expect(workspaceBotLimit({}, true)).toEqual({ limit: 100, ignored: null });
  expect(limit("")).toEqual({ limit: 100, ignored: null });
  expect(limit("250")).toEqual({ limit: 250, ignored: null });
  expect(limit(" 250 ")).toEqual({ limit: 250, ignored: null });
  expect(limit("100")).toEqual({ limit: 100, ignored: null });
  expect(limit("10000")).toEqual({ limit: 10_000, ignored: null });
  expect(limit("999999")).toMatchObject({ limit: 10_000, ignored: expect.stringContaining("above 10000") });
  expect(limit("9".repeat(400))).toMatchObject({ limit: 10_000 });
});

it("OMB_MAX_WORKSPACE_BOTS never lowers the limit, and anything but a whole number keeps 100", () => {
  for (const value of ["0", "-5", "50", "99", "abc", "2.5", "250.0", "1e3", "0x200", "+300", "Infinity", "300 bots"]) {
    expect(workspaceBotLimit({ OMB_MAX_WORKSPACE_BOTS: value }, true), value).toMatchObject({ limit: 100, ignored: expect.stringContaining("whole number") });
  }
});

it("a Cloud home, a Cloud team or a hosted workspace keeps the plan's 100 bots and says the setting was ignored", () => {
  const cloudHome = { OMB_CLOUD_ROLE: "home", OMB_MAX_WORKSPACE_BOTS: "5000" }, cloudTeam = { OMB_CLOUD_ROLE: "team", OMB_MAX_WORKSPACE_BOTS: "5000" };
  const hosted = { OMB_ADMIN_URL: "https://admin.example.test", OMB_ADMIN_WORKSPACE: "acme", OMB_MAX_WORKSPACE_BOTS: "5000" };
  // The server's own signal (server/index.ts): self-hosted is neither a Cloud home nor a hosted workspace.
  const selfHosted = (env: NodeJS.ProcessEnv) => !cloudHomeConfigured(env) && !hostedWorkspaceConfigured(env);
  for (const env of [cloudHome, cloudTeam, hosted]) {
    expect(selfHosted(env)).toBe(false);
    expect(workspaceBotLimit(env, selfHosted(env))).toMatchObject({ limit: 100, ignored: expect.stringContaining("ignored on a MausBot Cloud or hosted workspace") });
  }
  expect(workspaceBotLimit({ OMB_CLOUD_ROLE: "home" }, false)).toEqual({ limit: 100, ignored: null });
  const own = { OMB_MAX_WORKSPACE_BOTS: "5000" };
  expect(workspaceBotLimit(own, selfHosted(own))).toEqual({ limit: 5000, ignored: null });
});

it("event logs are trimmed past a default ceiling where no limit is set, and past the person's limit where one is", () => {
  const none = {} as AppConfig, set = { threads: { maxConcurrentPerBot: 2, eventLogMaxBytes: 1024 * 1024 } } as AppConfig;
  expect(threadEventLogMaxBytes(none)).toBeNull();
  expect(threadLogCapOrDefault(threadEventLogMaxBytes(none))).toBe(DEFAULT_THREAD_EVENT_LOG_MAX_BYTES);
  expect(threadLogCapOrDefault(threadEventLogMaxBytes(set))).toBe(1024 * 1024);
});
