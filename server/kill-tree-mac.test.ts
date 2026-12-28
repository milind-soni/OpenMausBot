import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureCliTree, killCliTree, spawnCli } from "./procs.ts";

vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});
const { execFileSync: realExecFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
const ps = vi.mocked(execFileSync);
const realPs = (args: unknown) => String(realExecFileSync("/bin/ps", args as string[], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }));

const IDLE = "setInterval(() => {}, 1000)";
let helper = 0;

beforeEach(() => { ps.mockReset().mockImplementation(realExecFileSync); });
afterEach(() => {
  if (helper) try { process.kill(helper, "SIGKILL"); } catch {}
  helper = 0;
});

/** An engine whose one helper leads a session of its own and runs `onTerm` when it is asked to stop. */
async function engineWithHelper(onTerm: string) {
  const source = `process.on("SIGTERM", () => { ${onTerm} }); console.log(process.pid); ${IDLE}`;
  const engine = spawnCli(process.execPath, ["-e", `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(source)}], { detached: true, stdio: ["ignore", "inherit", "ignore"] }); ${IDLE}`], { stdio: ["pipe", "pipe", "pipe"] });
  helper = Number(String((await once(engine.stdout, "data"))[0]));
  return engine;
}

const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe.runIf(process.platform === "darwin")("stopping an engine on a Mac", () => {
  it("runs ps at most four times a second while a helper takes its time", async () => {
    const engine = await engineWithHelper("setTimeout(() => process.exit(0), 700)");
    const stopped = killCliTree(engine);
    const listings = ps.mock.calls.filter(([file, args]) => file === "/bin/ps" && Array.isArray(args) && args.includes("-A")).length;
    ps.mockClear();
    const started = performance.now();
    await expect(stopped).resolves.toBe(true);
    expect(listings).toBe(1);
    expect(running(helper)).toBe(false);
    expect(ps.mock.calls.length).toBeLessThanOrEqual(Math.ceil((performance.now() - started) / 250));
  }, 20_000);

  it("runs no ps for a helper that ends soon after the engine", async () => {
    const engine = await engineWithHelper("setTimeout(() => process.exit(0), 100)");
    const stopped = killCliTree(engine);
    ps.mockClear();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await expect(stopped).resolves.toBe(true);
    } finally {
      clock.mockRestore();
    }
    expect(ps).not.toHaveBeenCalled();
    expect(running(helper)).toBe(false);
  }, 10_000);

  it("does not call a helper stopped that it may not signal", async () => {
    const engine = await engineWithHelper("");
    const kill = process.kill.bind(process);
    const signals = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === helper) throw Object.assign(new Error("denied"), { code: "EPERM" });
      return kill(pid, signal);
    });
    try {
      await expect(killCliTree(engine, 50)).resolves.toBe(false);
    } finally {
      signals.mockRestore();
    }
  }, 10_000);

  it("neither waits for nor signals a program that has a dead helper's number", async () => {
    const engine = spawnCli(process.execPath, ["-e", IDLE], { stdio: ["pipe", "pipe", "pipe"] });
    const other = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    try {
      ps.mockImplementationOnce((_file, args) => `${realPs(args)}${other.pid} ${engine.pid} S Mon Jan  1 10:00:00 2024\n`);
      captureCliTree(engine);
      const stopped = killCliTree(engine);
      ps.mockClear();
      await expect(stopped).resolves.toBe(true);
      expect(ps).not.toHaveBeenCalled();
      expect(running(other.pid!)).toBe(true);
    } finally {
      other.kill("SIGKILL");
    }
  }, 20_000);

  it.each([[5_000, "while it waits"], [100, "at the time limit"]])("counts an exited helper that nobody has collected as gone (limit %i ms: %s)", async (limit) => {
    const engine = await engineWithHelper("");
    const signals = vi.spyOn(process, "kill");
    try {
      const stopped = killCliTree(engine, limit);
      ps.mockImplementation((_file, args) => realPs(args).replace(/^(\s*\d+\s+\d+\s+)\S+/gm, "$1Z"));
      const started = performance.now();
      await expect(stopped).resolves.toBe(true);
      expect(performance.now() - started).toBeLessThan(3_000);
      expect(signals.mock.calls.map(([, signal]) => signal)).not.toContain("SIGKILL");
    } finally {
      signals.mockRestore();
    }
  }, 20_000);
});
