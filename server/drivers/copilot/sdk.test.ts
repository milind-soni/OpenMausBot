import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { cliEnvironment, type CopilotSdk, failureKind, startCopilot, stopCopilot } from "./sdk.ts";

it.each([
  ["old_cli", "SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 3."],
  ["new_cli", "SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 5."],
  ["signed_out", "Request models.list failed with message: Not authenticated. Please authenticate first."],
  ["session_missing", "Request session.resume failed with message: Failed to load session events: Session not found: 1631662a"],
  ["session_missing", "Request session.resume failed with message: Session 1fc1e0f3 has no saved events to resume"],
  ["other", "Request session.send failed with message: Something else"],
])("reads %s from Copilot's own words", (kind, message) => {
  expect(failureKind(new Error(message))).toBe(kind);
});

it("gives the CLI no switch for skipping approvals, and no mark of this process that its programs would inherit", () => {
  const env = { HOME: "/home/me", ELECTRON_RUN_AS_NODE: "1", Copilot_Allow_All: "true" };
  expect(cliEnvironment(env, { path: "/bin/copilot", args: [] })).toEqual({ HOME: "/home/me" });
  // The SDK runs a script with this process's own program, which in the desktop app is Electron.
  expect(cliEnvironment(env, { path: "/npm/npm-loader.js", args: [] })).toEqual({ HOME: "/home/me", ELECTRON_RUN_AS_NODE: "1" });
});

describe("the CLI the SDK starts", () => {
  /** An SDK whose client starts a program and is done with that as `started` says. */
  function starting(script: string, started: (cli: ChildProcess) => Promise<unknown>) {
    const command = { path: process.execPath, args: ["-e", script] };
    const seen = { ended: vi.fn(), forceStop: vi.fn(async () => {}), cli: undefined as unknown as ChildProcess };
    class CopilotClient {
      forceStop = seen.forceStop;
      async start() {
        seen.cli = spawn(command.path, command.args, { stdio: "ignore" });
        await started(seen.cli);
      }
    }
    const sdk = { CopilotClient, RuntimeConnection: { forSpawnedStdio: (options: unknown) => options } } as unknown as CopilotSdk;
    return { ...seen, get cli() { return seen.cli; }, client: startCopilot({ sdk, command, env: {}, cwd: process.cwd(), version: "1.2.3", ended: seen.ended }) };
  }

  // The SDK keeps this to itself until somebody calls it.
  it("is known to have ended", async () => {
    const started = starting("setInterval(() => {}, 1000)", (cli) => once(cli, "spawn"));
    await started.client;
    expect(started.ended).not.toHaveBeenCalled();
    started.cli.kill("SIGKILL");
    await once(started.cli, "exit");
    expect(started.ended).toHaveBeenCalledOnce();
  });

  it("gives its reason when it ends before it is ready", async () => {
    const started = starting("process.exit(1)", async (cli) => { await once(cli, "exit"); throw new Error("CLI server exited with code 1"); });
    await expect(started.client).rejects.toMatchObject({ message: "CLI server exited with code 1", data: { unstarted: true } });
    expect(started.forceStop).toHaveBeenCalledOnce();
    expect(started.ended).not.toHaveBeenCalled();
  });

  it("is ended by force when it does not end when asked", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const client = { stop: () => new Promise(() => {}), forceStop: vi.fn(async () => {}) };
    const stopped = stopCopilot(client as never);
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;
    expect(client.forceStop).toHaveBeenCalledOnce();
  });
});
