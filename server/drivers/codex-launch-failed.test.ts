// A Codex turn whose process never starts: it ends with the reason, and the conversation's next turn runs.
import { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { SendTurnInput } from "../contracts.ts";
import * as procs from "../procs.ts";
import { useCodexTurns } from "../testing/codex-driver-turns.ts";
import { codexLaunchFailure, codexTurnStart } from "./codex-launch-failed.ts";
import { codexLaunchesStarting } from "./codex-process.ts";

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

  // Linux refuses one variable over 128 KB; macOS about 1 MB in all.
  it.skipIf(process.platform === "win32")("ends the turn when its tool servers are more than a process may be given", async () => {
    await fx.create({ mode: "happy" });
    const server = { command: "python3", args: ["-c", ...Array.from({ length: 60 }, () => "x".repeat(4_000))], env: {} };
    const custom = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`tool${index}`, server]));
    const { done, events } = await run({ toolScope: { deny: ["mcp:other:write"] }, integrations: { custom } });
    expect(types(events)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
    expect((events[1] as { message: string }).message).toContain("E2BIG");
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });
  });
});

describe("codexLaunchFailure", () => {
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
