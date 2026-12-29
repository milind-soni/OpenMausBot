// A tool whose configuration is longer than one environment variable may be: it reaches the gate, and leaves nothing behind.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { boxEnvironment } from "./bot-box/env.ts";
import { gateServer } from "./mcp-gate-config.ts";
import { PRIVATE_VALUES_MAX, PRIVATE_VALUE_MAX, joinPrivateValue, movePrivateConfigs, readPrivateConfig, splitPrivateValue, sweepPrivateConfigs } from "./mcp-private-config.ts";
import { isSecretName } from "./redact.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { LONG_ARGS_SIZE, LONG_PROGRAM_SIZE, listedTools, longArgsTool, longProgramTool, refusedArgumentTool } from "./testing/long-args-tool.ts";

/** How many of the next renames are refused, as Windows does while a virus scanner holds the file. */
const refusals = vi.hoisted(() => ({ left: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, renameSync: (from: string, to: string) => {
    if (refusals.left > 0) { refusals.left -= 1; throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" }); }
    fs.renameSync(from, to);
  } };
});

const GATE = join(dirname(fileURLToPath(import.meta.url)), "mcp-gate.ts");
const name = (digit: string, kind = "GATE") => `OMB_${kind}_CONFIG_${digit.repeat(64)}`;
const waiter = () => spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
const ended = (child: ChildProcess) => new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });

let scratch: string;
const children: ChildProcess[] = [];
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "omb-private-config-"));
  for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, scratch);
});
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) await ended(child);
  vi.unstubAllEnvs();
  await removeTempDir(scratch);
});
const start = <T extends ChildProcess>(child: T): T => { children.push(child); return child; };

describe("a value split over variables", () => {
  it("comes back the same, in parts any system takes", () => {
    const value = { args: ["é\n\"${HOME}\" 🐭".repeat(8_000)] };
    const parts = splitPrivateValue("OMB_GATE_UPSTREAM", JSON.stringify(value));
    expect(Object.keys(parts).slice(0, 2)).toEqual(["OMB_GATE_UPSTREAM", "OMB_GATE_UPSTREAM_1"]);
    for (const part of Object.values(parts)) {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(PRIVATE_VALUE_MAX);
      expect(part).not.toContain("$");
    }
    expect(JSON.parse(joinPrivateValue(parts, "OMB_GATE_UPSTREAM"))).toEqual(value);
    // A secret cut in two is no secret a log would recognise: every part is masked by its name.
    expect(Object.keys(parts).every(isSecretName)).toBe(true);
    expect(boxEnvironment(parts, new Set())).toEqual(parts);
  });

  it("leaves an ordinary value alone", () => {
    expect(splitPrivateValue("OMB_GATE_UPSTREAM", '{"a":"$é"}')).toEqual({ OMB_GATE_UPSTREAM: '{"a":"$é"}' });
    expect(joinPrivateValue({}, "OMB_GATE_UPSTREAM")).toBe("");
  });
});

describe("configurations in files", () => {
  const long = JSON.stringify({ a: "x".repeat(PRIVATE_VALUE_MAX) });

  it("moves only what is too long, by name and by size", () => {
    const env = { [name("a")]: long, [name("b", "REMOTE_MCP")]: long, [name("c")]: '{"b":"1"}', OTHER: long };
    const moved = movePrivateConfigs(env);
    expect(moved.files).toHaveLength(1); // the same content, one file
    expect(env).toMatchObject({ [name("c")]: '{"b":"1"}', OTHER: long });
    expect(env[name("a")]!.length).toBeLessThan(1_000);
    expect(env[name("b", "REMOTE_MCP")]).toBe(env[name("a")]);
  });

  it("moves the longest of many until the rest fit together", () => {
    const env = Object.fromEntries(Array.from({ length: 15 }, (_, index) => [name(index.toString(16)), JSON.stringify({ a: String(index).padEnd(28_000, "x") })]));
    expect(movePrivateConfigs(env).files.length).toBeGreaterThan(3);
    expect(Object.values(env).join("").length).toBeLessThan(PRIVATE_VALUES_MAX + 10_000);
  });

  it("changes the environment when the tool changes, and only then", () => {
    const moved = (value: string) => { const env = { [name("a")]: value }; movePrivateConfigs(env); return env[name("a")]; };
    expect(moved(long)).toBe(moved(long));
    expect(moved(long)).not.toBe(moved(long.replace("x", "y")));
  });

  it("keeps the file, for this user only, until the last process that has it ends", async () => {
    const env = { [name("a")]: long }, moved = movePrivateConfigs(env), file = moved.files[0]!;
    expect(existsSync(file)).toBe(false);
    const first = start(moved.heldBy(waiter)), second = start(movePrivateConfigs({ [name("a")]: long }).heldBy(waiter));
    expect(readPrivateConfig(env[name("a")])).toEqual(JSON.parse(long));
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    }
    await ended(first);
    expect(existsSync(file)).toBe(true);
    await ended(second);
    expect(existsSync(file)).toBe(false);
  });

  it("removes the file when the process cannot start", async () => {
    const moved = movePrivateConfigs({ [name("a")]: long });
    expect(() => moved.heldBy(() => { throw new Error("spawn E2BIG"); })).toThrow("E2BIG");
    expect(existsSync(moved.files[0]!)).toBe(false);
    const missing = moved.heldBy(() => spawn(join(scratch, "not-there")));
    await new Promise((resolve) => missing.once("error", resolve));
    expect(existsSync(moved.files[0]!)).toBe(false);
  });

  // A file-size limit stops the write halfway, as a full disk does.
  it.skipIf(process.platform === "win32")("leaves no half file for the next launch when the write stops partway", () => {
    const script = `import { readdirSync } from "node:fs";
      import { dirname } from "node:path";
      const { movePrivateConfigs } = await import(${JSON.stringify(pathToFileURL(join(dirname(GATE), "mcp-private-config.ts")).href)});
      const moved = movePrivateConfigs({ ${name("a")}: JSON.stringify({ a: "x".repeat(40_000) }) });
      const launches = [1, 2].map(() => { try { moved.heldBy(() => { throw new Error("launched"); }); } catch (error) { return error.code ?? error.message; } });
      console.log(JSON.stringify({ launches, left: readdirSync(dirname(moved.files[0])) }));`;
    const { stdout, stderr } = spawnSync("/bin/sh", ["-c", 'ulimit -S -f 8 && exec "$0" "$@"', process.execPath, "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { encoding: "utf8" });
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ launches: ["EFBIG", "EFBIG"], left: [] });
  });

  it("starts the process when the file's rename is refused for a moment", () => {
    const env = { [name("a")]: long }, moved = movePrivateConfigs(env), file = moved.files[0]!;
    refusals.left = 1;
    start(moved.heldBy(waiter));
    expect(refusals.left).toBe(0);
    expect(readPrivateConfig(env[name("a")])).toEqual(JSON.parse(long));
    expect(readdirSync(dirname(file)).filter((entry) => !entry.endsWith(".json"))).toEqual([]);
  });

  it("works on after a cleaner took the folder", () => {
    const folder = dirname(movePrivateConfigs({ [name("a")]: long }).files[0]!);
    const again = mkdtempSync(join(scratch, "other-"));
    for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, again);
    expect(existsSync(folder)).toBe(true);
    return removeTempDir(folder).then(() => {
      const moved = movePrivateConfigs({ [name("a")]: long });
      expect(dirname(dirname(moved.files[0]!))).toBe(again);
      start(moved.heldBy(waiter));
      expect(existsSync(moved.files[0]!)).toBe(true);
    });
  });

  it("sweeps what a killed server left, and nobody else's", async () => {
    const gone = start(waiter());
    await ended(gone);
    const running = start(waiter());
    const folders = [`omb-mcp-config-${gone.pid}-old`, `omb-mcp-config-${process.pid}-old`, `omb-mcp-config-${running.pid}-live`, "omb-mcp-config-notes"];
    for (const folder of folders) mkdirSync(join(scratch, folder));
    sweepPrivateConfigs();
    expect(readdirSync(scratch).sort()).toEqual([folders[2], folders[3]].sort());
  });
});

describe("a tool with 200,000 characters of arguments behind the gate", () => {
  const input = { name: "long", threadId: "t", budget: 0, toolScope: { deny: ["mcp:other:write"] }, nodeEnv: { ELECTRON_RUN_AS_NODE: "1" } };
  const gate = (mount: { args: string[]; env: Record<string, string> }) =>
    spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", GATE, ...mount.args.slice(1)], { env: { ...process.env, ...mount.env }, stdio: ["pipe", "pipe", "pipe"] });
  const tools = [{ name: "probe", description: `size ${LONG_ARGS_SIZE}` }];

  it("lists its tools for an engine that starts the gate itself", async () => {
    const mount = gateServer({ ...input, server: longArgsTool() })!;
    expect(Math.max(...Object.values(mount.env).map((value) => Buffer.byteLength(value)))).toBeLessThanOrEqual(PRIVATE_VALUE_MAX);
    expect(await listedTools(start(gate(mount)))).toMatchObject(tools);
  });

  it.runIf(process.platform === "linux")("is more than Linux takes in one variable", () => {
    const { env } = gateServer({ ...input, server: longArgsTool(), configEnvName: name("a") })!;
    expect(() => spawn(process.execPath, ["-e", "0"], { env: { PATH: process.env.PATH, ...env } })).toThrow("E2BIG");
    movePrivateConfigs(env);
    start(spawn(process.execPath, ["-e", "0"], { env: { PATH: process.env.PATH, ...env } }));
  });

  it("lists its tools for Codex, from the file", async () => {
    const mount = gateServer({ ...input, server: longArgsTool(), configEnvName: name("a") })!;
    const moved = movePrivateConfigs(mount.env);
    expect(moved.files).toHaveLength(1);
    expect(await listedTools(start(moved.heldBy(() => gate(mount))))).toMatchObject(tools);
    expect(readFileSync(moved.files[0]!, "utf8")).toContain("OMB_GATE_UPSTREAM");
  });

  it("lists its tools when one argument, its program, is 140,000 characters", async () => {
    const mount = gateServer({ ...input, server: longProgramTool(), configEnvName: name("a") })!;
    const moved = movePrivateConfigs(mount.env);
    expect(moved.files).toHaveLength(1);
    expect(await listedTools(start(moved.heldBy(() => gate(mount))))).toMatchObject([{ name: "probe", description: `size ${LONG_PROGRAM_SIZE}` }]);
    // The gate's configuration came in one file, and the gate hands the server its program in another.
    expect(readdirSync(scratch).filter((entry) => entry.startsWith("omb-mcp-start-"))).toHaveLength(1);
  });

  it("says why a server cannot start when one argument is longer than the system takes", async () => {
    const mount = gateServer({ ...input, server: refusedArgumentTool(), configEnvName: name("a") })!;
    const moved = movePrivateConfigs(mount.env);
    const refused = await listedTools(start(moved.heldBy(() => gate(mount)))).then(() => "", (error: Error) => error.message);
    // One line with the system's own code: no stack, and none of the argument.
    expect(refused).toMatch(/^ended with 1: mcp-gate\(long\): could not start .*: Error: spawn [A-Z0-9]+\n$/);
    expect(refused).not.toContain("xxx");
  });

  it("repeats nothing of a value with a NUL byte", async () => {
    const server = { command: process.execPath, args: ["tool.js", "key-1234\0"], env: {} };
    const refused = await listedTools(start(gate(gateServer({ ...input, server })!))).then(() => "", (error: Error) => error.message);
    expect(refused).toMatch(/^ended with 1: mcp-gate\(long\): could not start the server: [^\n]*NUL byte\n$/);
    expect(refused).not.toContain("key-1234");
  });
});
