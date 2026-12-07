// The runner beside a bot's Chrome in the Cloud's browser sandbox, against the fake Admin relay and provider
// (testing/fake-computer.ts): no real provider is called and no billable resource is made.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_BROWSER_VERSION } from "../browser-engine-release.ts";
import type { AppConfig } from "../config.ts";
import { createCloudBrowser, type CloudBrowserDeps } from "./index.ts";
import { createCloudBrowserRails } from "./rails.ts";
import { COMPUTER_DOOR_PORT, profileKey, providerOps } from "./remote.ts";
import { openRunner, RUNNER_PORT, RUNNER_PROTOCOL, RunnerBusy, runnerClient, RunnerRefused, RunnerUnreachable } from "./runner.ts";
import { RELAY_KEY, RELAY_TOKEN, startFakeComputer, type FakeComputer } from "./testing/fake-computer.ts";

let fake: FakeComputer;
let dir: string;
let logs: string[];
let browsers: ReturnType<typeof createCloudBrowser>[];

beforeEach(async () => {
  fake = await startFakeComputer();
  vi.stubEnv("OMB_CLOUD_BOAT_URL", `${fake.base}/api/v1`);
  vi.stubEnv("OMB_CLOUD_BOAT_TOKEN", RELAY_KEY);
  vi.stubEnv("OMB_CLOUD_BROWSER", undefined);
  dir = mkdtempSync(join(tmpdir(), "cloud-browser-runner-"));
  logs = [];
  browsers = [];
});

afterEach(async () => {
  for (const browser of browsers) browser.closeAll();
  vi.unstubAllEnvs();
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});

function browser(lever: "on" | undefined, overrides: Partial<CloudBrowserDeps> = {}) {
  const now = () => Date.UTC(2026, 11, 6, 10, 0, 0);
  const created = createCloudBrowser({
    dataDir: dir,
    ops: () => providerOps(() => ({}) as AppConfig),
    used: () => {},
    closeEngine: async () => {},
    held: () => false,
    now,
    log: (line) => { logs.push(line); },
    pollMs: 5,
    rails: createCloudBrowserRails({ dataDir: dir, now }),
    disk: () => ({ free: 100 * 1024 ** 3, total: 200 * 1024 ** 3 }),
    env: lever ? { OMB_CLOUD_BROWSER_RUNNER: lever } : {},
    ...overrides,
  });
  browsers.push(created);
  return created;
}

const request = { session: "bot-scout", botId: "scout", refusal: null };
const hostedPorts = () => fake.requests.filter((one) => one.path.endsWith("/host")).map((one) => one.body);
const opensInSandbox = (opened: object) => expect(opened).toHaveProperty("cdpUrl");

describe("a bot's browser in the sandbox with the runner beside its Chrome", () => {
  it("uses the runner only behind its lever: without it nothing of the runner is asked for, even when the launch says it is ready", async () => {
    fake.runner = "ready";
    const cloud = browser(undefined);
    opensInSandbox(await cloud.open(request));
    expect(cloud.runner("bot-scout")).toBeNull();
    expect(hostedPorts()).toEqual([{ port: COMPUTER_DOOR_PORT, localhost: true }]);
    expect(logs.some((line) => line.includes("runner"))).toBe(false);
  });

  it("with the lever, a ready runner that names this protocol and agent-browser is the session's for its whole life", async () => {
    fake.runner = "ready";
    const cloud = browser("on");
    opensInSandbox(await cloud.open(request));
    expect(hostedPorts()).toEqual([{ port: COMPUTER_DOOR_PORT, localhost: true }, { port: RUNNER_PORT, localhost: true }]);
    const runner = cloud.runner("bot-scout");
    expect(runner).not.toBeNull();
    expect(logs.at(-1)).toMatch(/opened in the Cloud's browser sandbox with its runner$/);
    // One request carries the whole plan, with the relay's token as its cookie and this open's door secret.
    const results = await runner!.plan([{ kind: "command", body: { action: "stream_status" } }, { kind: "tool", name: "agent_browser_click", arguments: { selector: "@e2" } }], { deadlineMs: 5_000 });
    expect(results).toEqual([
      { ok: true, at: 0, ms: 1, value: { success: true, data: { action: "stream_status" } } },
      { ok: true, at: 1, ms: 1, value: { content: [{ type: "text", text: "agent_browser_click" }] } },
    ]);
    expect(fake.plans).toEqual([{ key: profileKey("scout"), steps: [{ kind: "command", body: { action: "stream_status" } }, { kind: "tool", name: "agent_browser_click", arguments: { selector: "@e2" } }], deadlineMs: 5_000 }]);
    // A second call of the session finds the same runner; a close ends it with the session.
    opensInSandbox(await cloud.open(request));
    expect(cloud.runner("bot-scout")).toBe(runner);
    await cloud.close("bot-scout");
    expect(cloud.runner("bot-scout")).toBeNull();
  });

  it("opens through the door alone, saying why, when the runner is still being fetched, or answers as another protocol or agent-browser", async () => {
    const cases: Array<[() => void, string]> = [
      [() => { fake.runner = "installing"; }, "not-ready"],
      [() => { fake.runner = null; }, "not-ready"],
      [() => { fake.runner = "ready"; fake.runnerHello = { protocol: RUNNER_PROTOCOL + 1, agentBrowser: AGENT_BROWSER_VERSION }; }, "protocol"],
      [() => { fake.runner = "ready"; fake.runnerHello = { protocol: RUNNER_PROTOCOL, agentBrowser: "0.0.1" }; }, "version"],
      [() => { fake.runner = "ready"; fake.runnerHello = 500; }, "no-answer"],
    ];
    for (const [given, why] of cases) {
      fake.runnerHello = { protocol: RUNNER_PROTOCOL, agentBrowser: AGENT_BROWSER_VERSION };
      given();
      const cloud = browser("on");
      opensInSandbox(await cloud.open(request));
      expect(cloud.runner("bot-scout"), why).toBeNull();
      expect(logs.some((line) => line.endsWith(`the sandbox's runner is not used (${why}); its actions go through the door`)), why).toBe(true);
      await cloud.close("bot-scout");
      logs = [];
    }
    // A runner still being fetched costs no relay call for its port.
    expect(hostedPorts().filter((one) => one?.port === RUNNER_PORT)).toHaveLength(3);
  });

  it("never lets the runner's port fail or slow the open: a refused host, or one that hangs, leaves the session on the door", async () => {
    fake.runner = "ready";
    const refusing = providerOps(() => ({}) as AppConfig);
    const ops = { ...refusing, host: (boxId: string, port: number) => (port === RUNNER_PORT ? Promise.reject(new Error("refused")) : refusing.host(boxId, port)) };
    const cloud = browser("on", { ops: () => ops });
    opensInSandbox(await cloud.open(request));
    expect(cloud.runner("bot-scout")).toBeNull();
    expect(logs.some((line) => line.includes("runner is not used (no-route)"))).toBe(true);
    const hanging = await openRunner(new Promise(() => {}), () => null, "a".repeat(16), "b".repeat(48), { withinMs: 20 });
    expect(hanging).toEqual({ skip: "slow" });
  });
});

describe("the runner's client", () => {
  async function client() {
    fake.runner = "ready";
    const cloud = browser("on");
    opensInSandbox(await cloud.open(request));
    return cloud.runner("bot-scout")!;
  }

  it("says a busy runner, a refusal and a failed relay apart: only a refusal proves nothing ran", async () => {
    const runner = await client();
    fake.planAnswer = () => ({ status: 409, error: "busy" });
    await expect(runner.plan([{ kind: "command", body: { action: "console" } }])).rejects.toBeInstanceOf(RunnerBusy);
    fake.planAnswer = () => ({ status: 409, error: "this profile's browser is not running" });
    await expect(runner.plan([{ kind: "command", body: { action: "console" } }])).rejects.toEqual(new RunnerRefused(409, "this profile's browser is not running"));
    fake.planAnswer = () => ({ status: 400, error: "bad plan" });
    await expect(runner.plan([{ kind: "command", body: { action: "console" } }])).rejects.toEqual(new RunnerRefused(400, "bad plan"));
    fake.planAnswer = () => ({ status: 502, error: "upstream unavailable" });
    await expect(runner.plan([{ kind: "command", body: { action: "console" } }])).rejects.toBeInstanceOf(RunnerUnreachable);
    // An answer that is not one result per step is not trusted.
    fake.planAnswer = () => [{ ok: true, at: 1, ms: 1 }];
    await expect(runner.plan([{ kind: "command", body: { action: "console" } }, { kind: "command", body: { action: "errors" } }])).rejects.toBeInstanceOf(RunnerUnreachable);
    fake.planAnswer = () => [{ skipped: "if", at: 1 }, { ok: false, at: 2, ms: 3, error: "timed out", timedOut: true }];
    expect(await runner.plan([{ kind: "command", body: { action: "console" } }, { kind: "command", body: { action: "errors" } }]))
      .toEqual([{ skipped: "if", at: 1 }, { ok: false, at: 2, ms: 3, error: "timed out", timedOut: true }]);
  });

  it("refuses an oversized plan itself, sends nothing for an empty one, and keeps a plan's deadline within the runner's limit", async () => {
    const runner = await client();
    await expect(runner.plan(Array.from({ length: 65 }, () => ({ kind: "command" as const, body: { action: "console" } })))).rejects.toBeInstanceOf(RunnerRefused);
    expect(await runner.plan([])).toEqual([]);
    await runner.plan([{ kind: "command", body: { action: "console" } }], { deadlineMs: 10 * 60_000 });
    expect(fake.plans.map((plan) => plan.deadlineMs)).toEqual([120_000]);
  });

  it("is unreachable, never refused, when the relay is gone or the call is aborted", async () => {
    const gone = runnerClient(new URL(`http://127.0.0.1:9/?_token=${RELAY_TOKEN}`), "a".repeat(16), "b".repeat(48));
    await expect(gone.plan([{ kind: "command", body: { action: "console" } }])).rejects.toBeInstanceOf(RunnerUnreachable);
    expect(await gone.hello()).toBeNull();
    const runner = await client();
    fake.stall.set("/plan", 2_000);
    const aborted = new AbortController();
    const pending = runner.plan([{ kind: "command", body: { action: "console" } }], { signal: aborted.signal });
    aborted.abort();
    await expect(pending).rejects.toBeInstanceOf(RunnerUnreachable);
  });
});
