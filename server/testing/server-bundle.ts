// With OMB_TEST_SERVER_BUNDLE=1 (CI's shards), a server a test starts is the bundle the app ships, not server/index.ts:
// loading about a thousand source files was half the processor time of every start, and of every helper process a turn
// starts, on a runner with a test file on each core. Without it, a local run keeps the sources, so a stack trace names them.
import childProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPOSITORY = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE = join(REPOSITORY, "server", "index.ts");
const BUNDLE = join(REPOSITORY, "dist-server", "index.js");

export const testServersFromBundle = () => process.env.OMB_TEST_SERVER_BUNDLE === "1";

/** A prelude that rewrites a module as it loads (a fixture's clock, say) names the source file, which the bundle has not. */
function rewritesSource(prelude: string): boolean {
  if (prelude.startsWith("data:")) return decodeURIComponent(prelude).includes("registerHooks");
  try {
    return readFileSync(prelude.startsWith("file:") ? fileURLToPath(prelude) : prelude, "utf8").includes("registerHooks");
  } catch {
    return true;
  }
}

/** The arguments of a process a test starts, the server's entry point replaced by the bundle's where that is the same server. */
export function bundledServerArgs(args: readonly string[]): readonly string[] {
  const entry = args.indexOf(SOURCE);
  if (entry === -1) return args;
  const preludes = args.slice(0, entry).filter((_, index) => ["--import", "--require"].includes(args[index - 1] ?? ""));
  return preludes.some(rewritesSource) ? args : args.with(entry, BUNDLE);
}

export function startTestServersFromBundle(): void {
  const { spawn } = childProcess;
  childProcess.spawn = ((command: string, args: unknown, ...rest: unknown[]) =>
    Reflect.apply(spawn, childProcess, [command, Array.isArray(args) ? bundledServerArgs(args) : args, ...rest])) as typeof spawn;
  syncBuiltinESMExports();
}
