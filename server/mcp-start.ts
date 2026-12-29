// Starts one MCP server for an engine that would otherwise put the server's whole program on a command line. The server
// has this process's own stdin, stdout and stderr, so nothing here reads, changes or logs what they say to each other.
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";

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

const FORWARDED = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
/** Node ignores the first two and opens its debugger on the third. */
const NOT_FATAL_TO_NODE: readonly NodeJS.Signals[] = ["SIGPIPE", "SIGXFSZ", "SIGUSR1"];

/** Ends as the server did, or with a shell's 128+n for a signal that would not end this process. */
function leave(code: number | null, signal: NodeJS.Signals | null): void {
  for (const name of FORWARDED) process.removeAllListeners(name);
  if (!signal || process.platform === "win32") process.exit(code ?? 1);
  const status = 128 + constants.signals[signal];
  if (NOT_FATAL_TO_NODE.includes(signal)) process.exit(status);
  process.kill(process.pid, signal);
  setTimeout(() => process.exit(status), 1_000);
}

const start = fileStart({ command, args });
if (start) process.on("exit", start.remove);
child = run(start ?? { command, args });
child.on("exit", (code, signal) => {
  if (stopping || !start?.waiting()) { start?.remove(); return leave(code, signal); }
  start.remove();
  process.stderr.write("mcp-start: the server did not read its program from the file, so it is started as configured\n");
  child = run({ command, args });
  child.on("exit", leave);
});
for (const signal of FORWARDED) process.on(signal, () => { stopping = true; child.kill(signal); });
