// With OMB_TEST_SERVER_BUNDLE=1 (CI's shards), a server a test starts is bundled as the app's is, not server/index.ts:
// loading about a thousand source files was half the processor time of every start, and of every helper process a turn
// starts, on a runner with a test file on each core. Without it, a local run keeps the sources, so a stack trace names them.
import childProcess, { type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inject } from "vitest";

const REPOSITORY = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE = join(REPOSITORY, "server", "index.ts");

declare module "vitest" {
  interface ProvidedContext {
    /** This run's own bundle (build-server-bundle.ts); absent where tests start the sources. */
    serverBundle?: string;
  }
}

const PRELUDE = /^(?:--import|--require|-r)(?:=(.*))?$/;

/** What node loads before its entry point, from its arguments or from NODE_OPTIONS. */
const preludesOf = (words: readonly string[]) =>
  words.flatMap((word, index) => {
    const flag = PRELUDE.exec(word);
    return flag ? [flag[1] ?? words[index + 1] ?? ""] : [];
  });

/** A prelude that rewrites one of the server's modules as it loads (a fixture's clock), or imports one to change what it
 * does, needs the source files: the bundle has no such module. */
function needsSources(prelude: string): boolean {
  const changesModules = (code: string) => /registerHooks|\.ts["'`]/.test(code);
  if (prelude.startsWith("data:")) return changesModules(decodeURIComponent(prelude));
  try {
    return changesModules(readFileSync(prelude.startsWith("file:") ? fileURLToPath(prelude) : prelude, "utf8"));
  } catch {
    return true;
  }
}

/** The arguments of a process a test starts, the server's entry point replaced by the bundle's where that is the same server. */
export function bundledServerArgs(bundle: string, args: readonly string[], nodeOptions = ""): readonly string[] {
  const entry = args.indexOf(SOURCE);
  if (entry === -1) return args;
  const preludes = [...preludesOf(args.slice(0, entry)), ...preludesOf(nodeOptions.split(/\s+/))];
  return preludes.some(needsSources) ? args : args.with(entry, bundle);
}

/** What node runs for the `openmausbot` command in a test: the bundle's where this run has one, else its source. */
export function cliEntry(): string {
  const bundle = inject("serverBundle");
  return bundle ? join(dirname(bundle), "openmausbot.js") : join(REPOSITORY, "server", "openmausbot.ts");
}

export function startTestServersFromBundle(bundle: string): void {
  const { spawn } = childProcess;
  childProcess.spawn = ((command: string, args: unknown, options?: SpawnOptions) =>
    Reflect.apply(spawn, childProcess, [
      command, Array.isArray(args) ? bundledServerArgs(bundle, args, (options?.env ?? process.env).NODE_OPTIONS) : args, options,
    ])) as typeof spawn;
  syncBuiltinESMExports();
}
