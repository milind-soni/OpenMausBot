// A Codex turn whose process never starts: it ends with the reason, and the conversation's next turn runs.
import { ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SendTurnInput } from "../contracts.ts";
import * as procs from "../procs.ts";
import { useCodexTurns } from "../testing/codex-driver-turns.ts";
import { longArgsTool, longProgramTool, refusedArgumentTool } from "../testing/long-args-tool.ts";
import { ChatGptPlanAuthController } from "./chatgpt-plan-auth.ts";
import { codexLaunchFailure, codexTurnStart } from "./codex-launch-failed.ts";
import { codexLaunchesStarting } from "./codex-process.ts";
import * as retry from "./retry.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));

describe("a Codex launch that throws", () => {
  const fx = useCodexTurns();
  const run = async (input: Partial<SendTurnInput> = {}) => {
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-launch", text: "hi", ...input });
    const done = await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    return { done, events: fx.recorder.events.filter((event) => event.turnId === turnId) };
  };
  /** The bot's own Codex process only: the sign-in check starts one too. */
  const failLaunches = (start: () => ReturnType<typeof procs.spawnCli>) => {
    const spawnCli = procs.spawnCli;
    return vi.spyOn(procs, "spawnCli").mockImplementation((...args: Parameters<typeof procs.spawnCli>) => args[3] === "bot" ? start() : spawnCli(...args));
  };
  const types = (events: Array<{ type: string }>) => events.map((event) => event.type);

  it("ends the turn with the reason and frees its slot, and the next turn runs", async () => {
    await fx.create({ mode: "happy" });
    const refused = failLaunches(() => { throw new Error("The box refuses this file."); });
    const { done, events } = await run();
    expect(types(events)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
    expect(events[1]).toMatchObject({ message: "Codex could not start: The box refuses this file." });
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });
    expect(codexLaunchesStarting()).toBe(0);

    refused.mockRestore();
    expect((await run()).done).toMatchObject({ ok: true });
  });

  it("ends the turn when there are no file descriptors left for the process's pipes", async () => {
    await fx.create({ mode: "happy" });
    failLaunches(() => {
      const child = new ChildProcess();
      process.nextTick(() => child.emit("error", Object.assign(new Error("spawn codex EMFILE"), { code: "EMFILE", syscall: "spawn codex" })));
      return child as ReturnType<typeof procs.spawnCli>;
    });
    const { events } = await run();
    expect(types(events)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
    expect((events[1] as { message: string }).message).toContain("EMFILE");
    expect(codexLaunchesStarting()).toBe(0);
  });

  // Linux starts nothing with more than 2 to 6 MB of arguments and environment, by its stack limit; macOS stops at 1 MB.
  it.skipIf(process.platform === "win32")("ends the turn when its tool servers are more than a process may be given", async () => {
    await fx.create({ mode: "happy" });
    const custom = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`tool${index}`, {
      command: "python3", args: [], env: Object.fromEntries(Array.from({ length: 10 }, (_, key) => [`TOOL${index}_${key}`, "x".repeat(16_000)])),
    }]));
    const { done, events } = await run({ integrations: { custom } });
    expect(types(events)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
    expect((events[1] as { message: string }).message).toContain("E2BIG");
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });
  });

  it.each<{ path: string; reason: string; env: Record<string, string>; create?: Parameters<typeof fx.create>[0]; input?: Partial<SendTurnInput> }>([
    { path: "crash", reason: "connection_reset", env: { FAKE_CODEX_LAUNCH_CRASHES: "1" } },
    { path: "sign-in", reason: "auth", env: { FAKE_CODEX_MISSING_BEARER: "1" } },
    { path: "refused web search", reason: "web_search_unsupported", env: { FAKE_CODEX_REFUSE_WEB_SEARCH: "1" }, create: { endpoint: true }, input: { model: "gateway-model" } },
    { path: "unsupported input", reason: "unsupported_input", env: {}, create: { mode: "plan-unsupported-input", authMode: "chatgpt-plan" },
      input: { model: "gpt-6.1-sol", resumeCursor: "audio-thread", recoveryText: "User: hi" } },
  ])("ends the turn, once, when an error comes before the relaunch after: $path", async ({ reason, env, create, input }) => {
    vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-plan-token");
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }] });
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    const codexHome = join(fx.scratch, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { refresh_token: "fixture" } }));
    await fx.create({ mode: "happy", ...create, environment: { HOME: fx.scratch, USERPROFILE: fx.scratch, CODEX_HOME: codexHome, FAKE_CODEX_STATE: join(fx.scratch, "launches"), ...env } });
    const spawned = vi.spyOn(procs, "spawnCli");
    vi.spyOn(retry, "interruptibleDelay").mockImplementationOnce(() => { throw new Error("no timer"); });

    const { done } = await run(input);
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });
    const bots = spawned.mock.results.filter((_, index) => spawned.mock.calls[index]![3] === "bot").map(({ value }) => value as ChildProcess);
    expect(bots).toHaveLength(1);
    expect(bots.filter((child) => child.exitCode === null && child.signalCode === null)).toEqual([]);

    expect((await run(input)).done).toMatchObject({ ok: true });
    const first = fx.recorder.events.filter((event) => event.turnId === done.turnId);
    expect(types(first).filter((type) => type !== "session.started")).toEqual(["turn.started", "turn.retrying", "runtime.error", "turn.completed"]);
    expect(first.find((event) => event.type === "turn.retrying")).toMatchObject({ reason });
    expect(first.find((event) => event.type === "runtime.error")).toMatchObject({ message: "Codex could not start: no timer" });
  });

  it("starts a bot with a tool selection and a tool with 200,000 characters of arguments", async () => {
    await fx.create({ mode: "happy", environment: { FAKE_CODEX_MCP_OVERRIDES: "1" } });
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_MCP_START = "1";
    const seen = async (mark: string) => {
      const { done, events } = await run({ toolScope: { deny: ["mcp:other:write"] }, integrations: { custom: { long: longArgsTool(mark) } } });
      expect(events.filter((event) => event.type === "runtime.error")).toEqual([]);
      expect(done).toMatchObject({ ok: true });
      const { env, argv, mcpStartup } = JSON.parse(readFileSync(dump, "utf8"));
      expect(mcpStartup.long).toMatchObject({ status: "ready" });
      expect(argv.join(" ")).not.toContain("omb-mcp-config-");
      return JSON.parse(Object.entries(env).find(([name]) => name.startsWith("OMB_GATE_CONFIG_"))![1] as string).configFile as string;
    };
    const first = await seen("a");
    expect(await seen("b")).not.toBe(first);
    await fx.instance.dispose();
    await vi.waitFor(() => expect(existsSync(first)).toBe(false));
  });

  it.each([
    { what: "starts a tool whose program is one argument of 140,000 characters", tool: longProgramTool, status: "ready" },
    { what: "blocks the prompt when the system refuses a tool's argument", tool: refusedArgumentTool, status: "failed" },
  ])("$what", async ({ tool, status }) => {
    await fx.create({ mode: "happy", environment: { FAKE_CODEX_MCP_OVERRIDES: "1" } });
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_MCP_START = "1";
    const { done, events } = await run({ toolScope: { deny: ["mcp:other:write"] }, integrations: { custom: { long: tool() } } });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpStartup.long).toMatchObject({ status });
    expect(events.filter((event) => event.type === "runtime.error")).toMatchObject(status === "ready" ? [] : [{ unsent: true }]);
    expect(done).toMatchObject(status === "ready" ? { ok: true } : { ok: false, stopReason: "mcp_startup_failed", mcpFailed: ["long"] });
    expect(seen.calls.some((call: { method: string }) => call.method === "turn/start")).toBe(status === "ready");
  });
});

describe("codexLaunchFailure", () => {
  it("repeats nothing of a value with a NUL byte", () => {
    for (const [args, env] of [[["key-1234\0"], {}], [[], { KEY: "key-1234\0" }]] as const) {
      let thrown: unknown;
      try { spawn(process.execPath, args, { env }); } catch (error) { thrown = error; }
      expect(String(thrown)).toContain("key-1234");
      expect(codexLaunchFailure(thrown, "codex", process.cwd())).toEqual({ message: expect.stringMatching(/^Codex could not start: (?!.*key-1234).*NUL byte\.$/), setup: false });
    }
  });

  it("never calls Codex missing over another file", () => {
    const open = Object.assign(new Error("ENOENT: no such file or directory, open '/data/box/seccomp.bpf'"), { code: "ENOENT", syscall: "open" });
    expect(codexLaunchFailure(open, "codex", process.cwd())).toEqual({ message: `Codex could not start: ${open.message}`, setup: false });
    expect(codexLaunchFailure(Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT", syscall: "spawn codex" }), "codex", process.cwd())).toMatchObject({ setup: true });
  });
});

describe("codexTurnStart", () => {
  const start = (stopped = false) => {
    const active = new Map([["t", { turnId: "mine" }]]), said: string[] = [];
    const turn = codexTurnStart({ threadId: "t", turnId: "mine", active, stopped: () => stopped, release: () => {},
      failure: () => ({ message: "no", setup: false }), emit: (event) => said.push(event.type === "turn.completed" ? event.stopReason : event.type) });
    return { active, said, turn };
  };

  it("ends a relaunch that throws once, and nothing after the turn ended", () => {
    const { active, said, turn } = start();
    turn.announce();
    turn.launchFailed(new Error("no"));
    turn.launchFailed(new Error("no"));
    expect(said).toEqual(["turn.started", "runtime.error", "spawn_error"]);
    expect(active.size).toBe(0);
  });

  it("reports a stopped turn as stopped and leaves another turn of the conversation alone", () => {
    const { active, said, turn } = start(true);
    active.set("t", { turnId: "other" });
    turn.launchFailed(new Error("no"));
    expect(said).toEqual(["turn.started", "interrupted"]);
    expect(active.get("t")).toEqual({ turnId: "other" });
  });
});
