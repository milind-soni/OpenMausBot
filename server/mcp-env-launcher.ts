// stdout is the MCP transport. Never log there.
import { spawn } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";

import { canRun } from "./container-init.ts";
import { findCliCandidates, resolveCliSpawn } from "./env-path.ts";
import { ownServerEnvironment } from "./mcp-server-env.ts";

/** A binary or a script with a #! line: the files execve takes. Node 24 aborts when it refuses one. A file that may be run but not read can only be a binary. */
function kernelRuns(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(2);
    readSync(fd, head, 0, 2, 0);
    return head[0]! >= 0x7f || head.toString("latin1") === "#!";
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const [carrier = "", command = "", ...rest] = process.argv.slice(2);
const env = ownServerEnvironment(carrier, process.env);
const target = resolveCliSpawn(command, rest, env);
const file = findCliCandidates(target.command, env.PATH ?? "").find(canRun);

if (process.platform !== "win32" && process.execve && file) {
  // Node 24 ignores these two signals and an ignored signal survives execve; dropping the last listener restores the default.
  for (const signal of ["SIGPIPE", "SIGXFSZ"]) process.on(signal, () => {}).removeAllListeners(signal);
  // As execvp does, any other script goes to the shell.
  if (kernelRuns(file)) process.execve(file, [target.command, ...target.args], env);
  else process.execve("/bin/sh", ["sh", file, ...target.args], env);
}

const server = spawn(target.command, target.args, { stdio: "inherit", env: { ...env, ...target.env }, windowsHide: true });
server.on("error", (error) => {
  process.stderr.write(`could not start ${command}: ${error.message}\n`);
  process.exit(127);
});
server.on("exit", (code) => process.exit(code ?? 1));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => server.kill(signal));
