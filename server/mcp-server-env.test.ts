import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { ownServerEnvironment, withOwnEnvNames } from "./mcp-server-env.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const NODE = process.execPath;

describe("a server's own environment", () => {
  const one = withOwnEnvNames("one", { command: "one", args: [], env: { Path: "C:\\one", omb_comms_token: "mine" } });
  const two = withOwnEnvNames("two", { command: "two", args: [], env: { PATH: "C:\\two" } });
  const shared = { PATH: "C:\\Windows", OMB_COMMS_TOKEN: "agents", SystemRoot: "C:\\Windows", ELECTRON_RUN_AS_NODE: "1", ...one.env, ...two.env };

  it("shares no name between mounts, or with the engine", () => {
    expect(new Set([...Object.keys(one.env), ...Object.keys(two.env)].map((name) => name.toUpperCase())).size).toBe(3);
  });

  it("replaces a shared name that differs only in case on Windows, where the two are one variable", () => {
    expect(ownServerEnvironment(one.args[1]!, shared, "win32")).toEqual({ SystemRoot: "C:\\Windows", Path: "C:\\one", omb_comms_token: "mine" });
    expect(ownServerEnvironment(two.args[1]!, shared, "win32")).toEqual({ OMB_COMMS_TOKEN: "agents", SystemRoot: "C:\\Windows", PATH: "C:\\two" });
  });

  it("keeps the flag a server of ours runs as Node with, and drops the one that is only the launcher's", () => {
    const ours = withOwnEnvNames("ours", { command: "ours", args: [], env: { ELECTRON_RUN_AS_NODE: "1" } });
    expect(ownServerEnvironment(ours.args[1]!, { ELECTRON_RUN_AS_NODE: "1", ...ours.env }, "linux")).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    expect(ownServerEnvironment(one.args[1]!, { ELECTRON_RUN_AS_NODE: "1" }, "linux")).toEqual({});
  });

  it("keeps such names apart elsewhere", () => {
    expect(ownServerEnvironment(one.args[1]!, shared, "linux")).toEqual({ PATH: "C:\\Windows", OMB_COMMS_TOKEN: "agents", SystemRoot: "C:\\Windows", Path: "C:\\one", omb_comms_token: "mine" });
  });
});

describe("the launcher", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-server-env-"));
  afterAll(() => removeTempDir(dir));
  // Windows has no execve, so there the launcher stays as the server's parent.
  const AS_PARENT = ["--import", "data:text/javascript,process.execve=undefined"];
  const start = (command: string, args: string[], env: Record<string, string> = {}, node: string[] = []) => {
    const launch = withOwnEnvNames("mount", { command, args, env });
    const { status, stdout, stderr } = spawnSync(launch.command, [...node, ...launch.args], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...launch.env }, encoding: "utf8", input: "from the client" });
    return { status, stdout, stderr };
  };
  const file = (name: string, text: string) => { const path = join(dir, name); writeFileSync(path, text); chmodSync(path, 0o755); return path; };

  it.each([["in its place", []], ["as its child", AS_PARENT]])("starts the server %s with its arguments, stdin, stdout and exit code", (_how, node) => {
    const script = file("echo.mjs", `import { readFileSync } from "node:fs";
      process.stdout.write(JSON.stringify([process.argv.slice(2), process.env.KEY, readFileSync(0, "utf8"), Object.keys(process.env).filter((name) => name.startsWith("OMB_SERVER_ENV_"))])); process.exitCode = 7;`);
    const { status, stdout } = start(NODE, [script, "a b", "--config-env", ""], { KEY: "mine" }, node);
    expect(JSON.parse(stdout)).toEqual([["a b", "--config-env", ""], "mine", "from the client", []]);
    expect(status).toBe(7);
  });

  it("says which command is missing", () => {
    expect(start("no-such-tool-server", [], { KEY: "mine" })).toMatchObject({ status: 127, stdout: "", stderr: expect.stringContaining("could not start no-such-tool-server") });
  });

  it.skipIf(process.platform === "win32")("finds the command on the server's own PATH, a script without a #! line included", () => {
    file("onpath", 'echo "$KEY" "$1"\n');
    expect(start("onpath", ["x"], { KEY: "mine", PATH: [dir, "/usr/bin", "/bin"].join(delimiter) })).toMatchObject({ status: 0, stdout: "mine x\n" });
  });

  it.skipIf(process.platform !== "linux")("leaves no signal ignored", () => {
    expect(start("grep", ["SigIgn", "/proc/self/status"], { KEY: "mine" }).stdout).toMatch(/^SigIgn:\s+0+\n$/);
  });

  it.each(["its input closes", "the launcher is stopped"])("leaves no server behind as its parent once %s", async (how) => {
    const script = file("wait.mjs", `process.stdout.write(String(process.pid)); process.stdin.resume();`);
    const launch = withOwnEnvNames("mount", { command: NODE, args: [script], env: { KEY: "mine" } });
    const launcher = spawn(launch.command, [...AS_PARENT, ...launch.args], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...launch.env }, stdio: ["pipe", "pipe", "inherit"] });
    const exited = once(launcher, "close");
    const pid = Number(String((await once(launcher.stdout, "data"))[0]));
    expect(pid).not.toBe(launcher.pid);
    if (how === "its input closes") launcher.stdin.end();
    else launcher.kill("SIGTERM");
    await exited;
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
