// Starts one MCP server for an engine that would otherwise put the server's whole program on a command line. The server
// has this process's own stdin, stdout and stderr, so nothing here reads, changes or logs what they say to each other.
import { spawn, type ChildProcess } from "node:child_process";

import { resolveCliSpawn } from "./env-path.ts";
import { fileStart, readDirectStart, type StartCommand } from "./mcp-inline-start.ts";

function configured(): ReturnType<typeof readDirectStart> {
  // JSON.parse quotes its input in its error, and the program may hold secrets.
  try { return readDirectStart(process.env); } catch { process.stderr.write("mcp-start: invalid private configuration\n"); process.exit(1); }
}
const { command, args, env } = configured();
let child: ChildProcess;
let stopping = false;

function run(target: StartCommand): ChildProcess {
  const resolved = resolveCliSpawn(target.command, target.args);
  const started = spawn(resolved.command, resolved.args, { stdio: "inherit", env, shell: false, windowsHide: true });
  started.on("error", (error: NodeJS.ErrnoException) => {
    process.stderr.write(`mcp-start: could not start the server (${error.code ?? "unknown"})\n`);
    process.exit(1);
  });
  return started;
}

/** Ends as the server did. */
function leave(code: number | null, signal: NodeJS.Signals | null): void {
  if (!signal || process.platform === "win32") process.exit(code ?? 1);
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  setInterval(() => {}, 1_000);
}

const start = fileStart({ command, args });
if (start) process.on("exit", start.remove);
child = run(start ?? { command, args });
child.on("exit", (code, signal) => {
  if (stopping || !start?.waiting()) { start?.remove(); return leave(code, signal); }
  start.remove();
  child = run({ command, args });
  child.on("exit", leave);
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => { stopping = true; child.kill(signal); });
