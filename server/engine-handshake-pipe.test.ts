import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { acpHandshake } from "./engine-handshake.ts";
import { killCliTree, spawnCli } from "./procs.ts";

vi.mock("./procs.ts", () => ({ spawnCli: vi.fn(), killCliTree: vi.fn(async () => true) }));

afterEach(() => {
  vi.clearAllMocks();
  vi.mocked(killCliTree).mockResolvedValue(true);
});

function fixture() {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  vi.mocked(spawnCli).mockReturnValue(child as ReturnType<typeof spawnCli>);
  const answer = () => child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } })}\n`);
  return { child, answer };
}

describe("engine update handshake pipe events", () => {
  it("accepts a reply buffered until after the process exits", async () => {
    const { child, answer } = fixture();
    const result = acpHandshake("fixture-agent", ["acp"], {});
    child.emit("exit", 0);
    answer();
    child.emit("close", 0);
    expect(await result).toBeNull();
    expect(killCliTree).toHaveBeenCalledExactlyOnceWith(child, 2_000);
  });

  it("reports a refusal buffered until after the process exits", async () => {
    const { child } = fixture();
    const result = acpHandshake("fixture-agent", ["acp"], {});
    child.emit("exit", 1);
    child.stdout.write(`${JSON.stringify({ id: 1, error: { message: "unsupported protocol" } })}\n`);
    child.emit("close", 1);
    expect(await result).toBe("it refused the ACP handshake: unsupported protocol");
    expect(killCliTree).toHaveBeenCalledTimes(1);
  });

  it("reads the final stderr diagnostic before reporting an early exit", async () => {
    const { child } = fixture();
    const result = acpHandshake("fixture-agent", ["acp"], {});
    child.emit("exit", 1);
    child.stderr.write("Missing optional runtime dependency\n");
    child.emit("close", 1);
    expect(await result).toBe("Missing optional runtime dependency");
    expect(killCliTree).toHaveBeenCalledTimes(1);
  });

  it("drains a real process reply when stdout is delivered after exit", async () => {
    const actual = await vi.importActual<typeof import("./procs.ts")>("./procs.ts");
    let closed: Promise<unknown> | undefined;
    const events: string[] = [];
    vi.mocked(spawnCli).mockImplementation((command, args, options) => {
      const child = actual.spawnCli(command, args, options);
      child.stdout.pause();
      child.stdout.on("data", () => events.push("data"));
      child.once("exit", () => { events.push("exit"); child.stdout.resume(); });
      child.once("close", () => events.push("close"));
      closed = once(child, "close");
      return child;
    });
    vi.mocked(killCliTree).mockImplementation(actual.killCliTree);
    const program = `const { writeSync } = require('node:fs');
process.stdin.once('data', () => {
  writeSync(1, JSON.stringify({ id: 1, result: { protocolVersion: 1 } }) + '\\n');
  process.exit(0);
});`;
    expect(await acpHandshake(process.execPath, ["-e", program], process.env)).toBeNull();
    await closed;
    expect(events).toEqual(["exit", "data", "close"]);
    expect(killCliTree).toHaveBeenCalledTimes(1);
  });

  it.each(["EPIPE", "ERR_STREAM_DESTROYED"])("reports %s instead of emitting an unhandled stdin error", async (code) => {
    const { child, answer } = fixture();
    const result = acpHandshake("fixture-agent", ["acp"], {});
    const error = Object.assign(new Error(`fixture input closed: ${code}`), { code });
    try {
      expect(() => child.stdin.emit("error", error)).not.toThrow();
      // Output already buffered by a child that exited must not turn the failed write into a passing handshake.
      answer();
      expect(await result).toBe(error.message);
      expect(killCliTree).toHaveBeenCalledExactlyOnceWith(child, 2_000);
      child.emit("exit", 1);
      expect(killCliTree).toHaveBeenCalledTimes(1);
    } finally {
      answer();
      await result;
    }
  });

  it("keeps a completed handshake settled when closing the child later errors its input", async () => {
    const { child, answer } = fixture();
    const result = acpHandshake("fixture-agent", ["acp"], {});
    answer();
    expect(await result).toBeNull();
    expect(() => child.stdin.emit("error", new Error("late input close"))).not.toThrow();
    expect(killCliTree).toHaveBeenCalledTimes(1);
  });

  it("continues to report a child process launch error", async () => {
    const { child } = fixture();
    const result = acpHandshake("fixture-agent", ["acp"], {});
    child.emit("error", new Error("fixture launch error"));
    expect(await result).toBe("fixture launch error");
    expect(killCliTree).toHaveBeenCalledTimes(1);
  });
});
