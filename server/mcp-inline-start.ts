// Starts an MCP server whose program is written out in its own start command (`python3 -c "<code>" …`, `node -e
// "<code>" …`) with that text in a private file instead of on the command line.
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Script } from "node:vm";

import { SPAWNED_PROXIES } from "./proxy-paths.ts";

/** Half of Windows' 32,767-character command line (which the interpreter's and the bot box's own arguments share), and far
 * more than anyone types by hand after `-c`. */
export const INLINE_ARGS_MAX = 16 * 1024;

export interface StartCommand { command: string; args: string[] }

interface InlineProgram {
  /** The interpreter's own options, ending with the one that takes the code. */
  options: string[];
  code: string;
  /** What the program finds after its first argument. */
  args: string[];
  loader: string;
}

const PYTHON = /(?:^|[\\/])python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i;
const PYTHON_FLAGS = /^-[bBdEIOPqRsSuv]+$/;
const PYTHON_CODE = /^-[bBdEIOPqRsSuv]*c$/;
/** Python 3.14 removes a common indent from `-c` code before running it, and older ones refuse such code. */
const INDENTED = /^(?:[ \t\f]*\r?\n)*[ \t\f]+[^\s]/;

/** Runs under the interpreter's own `-c`, so sys.path, sys.flags, `__main__` and the missing `__file__` are already the
 * program's (3.13 and later also keep the code's lines, for its tracebacks). It imports nothing that a file in the working folder could shadow, and removes the file before the program
 * runs: a file that is still there means the program never started. */
const PYTHON_LOADER = `def _omb_start(main):
    import sys
    system = __import__("nt" if sys.platform == "win32" else "posix")
    with open(sys.argv[1], "rb") as file:
        code, *args = [part.decode(sys.getfilesystemencoding(), sys.getfilesystemencodeerrors()) for part in file.read().split(b"\\0")]
    system.unlink(sys.argv[1])
    sys.argv[1:] = args
    if hasattr(sys, "orig_argv"):
        sys.orig_argv[-2:] = [code, *args]
    del main["_omb_start"]
    try:
        program = compile(code, "<string>", "exec", 0, True)
        try:
            sys.modules["linecache"]._register_code(program, code, "<string>")
        except Exception:
            pass
        exec(program, main)
    except BaseException:
        hook = sys.excepthook
        def without_loader(kind, error, trace):
            sys.excepthook = hook
            trace = trace.tb_next.tb_next
            error.__traceback__ = trace
            hook(kind, error, trace)
        sys.excepthook = without_loader
        raise
_omb_start(globals())`;

const NODE = /(?:^|[\\/])node(?:\.exe)?$/i;
const NODE_CODE = /^(?:-e|--eval)$/;
const NODE_FLAG = /^--(?:no-warnings|no-deprecation|trace-warnings|trace-deprecation|trace-uncaught|enable-source-maps|expose-gc|use-system-ca|use-openssl-ca|use-bundled-ca|use-env-proxy|(?:max-old-space-size|max-semi-space-size|stack-size|unhandled-rejections|disable-warning|dns-result-order|env-file)=.+)$/;

/** Runs under node's own `-e`, which has already made `require`, `module` and the other globals of its code. As with
 * Python, the file is gone before the program runs. process._eval is what child_process.fork() leaves out of a child's
 * options. A program that uses import() also gets node's "experimental" warning for the vm constant on stderr. */
const NODE_LOADER = `(() => {
  const fs = require("node:fs"), vm = require("node:vm"), file = process.argv[1];
  const start = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.unlinkSync(file);
  process.argv.splice(1, 1, ...start.args);
  process.execArgv.splice(0, process.execArgv.length, ...start.options, start.code);
  Object.defineProperty(process, "_eval", { ...Object.getOwnPropertyDescriptor(process, "_eval"), value: start.code });
  vm.runInThisContext(start.code, { filename: "[eval]",
    importModuleDynamically: vm.constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER ?? ((name) => import(name)) });
})()`;

function pythonProgram(args: readonly string[]): InlineProgram | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (PYTHON_CODE.test(arg)) {
      const code = args[i + 1];
      return code === undefined || INDENTED.test(code) ? null : { options: args.slice(0, i + 1), code, args: args.slice(i + 2), loader: PYTHON_LOADER };
    }
    if (arg === "-W" || arg === "-X") i++;
    else if (!PYTHON_FLAGS.test(arg) && !/^-[WX]./.test(arg)) return null;
  }
  return null;
}

function nodeProgram(args: readonly string[]): InlineProgram | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (NODE_CODE.test(arg)) {
      const code = args[i + 1];
      const rest = args.slice(i + 2);
      // node reads options after the code too, up to the first argument without a dash; `--` ends them and is dropped.
      if (code === undefined || (rest[0]?.startsWith("-") && rest[0] !== "--") || !isClassicScript(code)) return null;
      return { options: args.slice(0, i + 1), code, args: rest[0] === "--" ? rest.slice(1) : rest, loader: NODE_LOADER };
    }
    if (!NODE_FLAG.test(arg)) return null;
  }
  return null;
}

/** node runs `-e` code that does not parse as a classic script as an ES module or as TypeScript instead. */
function isClassicScript(code: string): boolean {
  try { new Script(code, { filename: "[eval]" }); return true; } catch { return false; }
}

/** The program in a start command that is too long for one; null when the command is started as it is. */
function inlineProgram(command: string, args: readonly string[]): InlineProgram | null {
  if (args.reduce((sum, arg) => sum + arg.length, 0) <= INLINE_ARGS_MAX || args.some((arg) => arg.includes("\0"))) return null;
  return PYTHON.test(command) ? pythonProgram(args) : NODE.test(command) ? nodeProgram(args) : null;
}

const FOLDER = "omb-mcp-start-";
/** A program reads its file within seconds of being started. */
const LEFT_BEHIND_MS = 60 * 60_000;

/** Only a starter and its server both killed at once, before the server has read its file, leave one behind. */
function removeLeftBehind(): void {
  const cutoff = Date.now() - LEFT_BEHIND_MS;
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(FOLDER)) continue;
    const folder = join(tmpdir(), name);
    try { if (statSync(folder).mtimeMs < cutoff) rmSync(folder, { recursive: true, force: true }); } catch {}
  }
}

export interface FileStart extends StartCommand {
  /** Whether the program has yet to take its file: one that has ended by then never ran. */
  waiting(): boolean;
  /** Removes whatever is left of the file and its folder. */
  remove(): void;
}

/** The same start with a long inline program in a file only this user can read; null to start the command as it is, also
 * when the file cannot be written. Called by the process that starts the server, so inside a bot box the file is in that
 * box's own /tmp. */
export function fileStart({ command, args }: StartCommand): FileStart | null {
  const program = inlineProgram(command, args);
  if (!program) return null;
  let file: string | undefined;
  const remove = () => { if (file) try { rmSync(dirname(file), { recursive: true, force: true }); } catch {} };
  try {
    removeLeftBehind();
    file = join(mkdtempSync(join(tmpdir(), FOLDER)), "program");
    const { options, code, args: rest, loader } = program;
    writeFileSync(file, loader === PYTHON_LOADER ? [code, ...rest].join("\0") : JSON.stringify({ options, code, args: rest }), { mode: 0o600, flag: "wx" });
    const written = file;
    return {
      command, args: [...options, loader, written], remove,
      waiting: () => { try { return statSync(written).isFile(); } catch { return false; } },
    };
  } catch {
    remove();
    return null;
  }
}

/** One variable per part: Linux caps a variable at 128 KB and Windows at 32,767 characters. */
export const START_ENV_PREFIX = "OMB_MCP_START_";
const START_ENV_PART = 30_000;
/** Linux starts nothing whose arguments and environment come to more than 2 MB. */
const START_ENV_MAX = 1_000_000;

/** A server an engine starts itself, handed to it as mcp-start.ts, which writes the file where the server runs. The result
 * depends only on the configured server, so a kept engine process still matches the next turn. Any other server, and one
 * whose environment would change how mcp-start.ts itself runs, is returned as it is. */
export function directStart<T extends StartCommand & { env?: Record<string, string> }>(server: T, execPath = process.execPath): T {
  if (server.env?.NODE_OPTIONS !== undefined || !inlineProgram(server.command, server.args)) return server;
  // Plain ASCII without `$`: engines expand `${NAME}` in a server's environment, and a part may end anywhere.
  const text = JSON.stringify({ command: server.command, args: server.args, asNode: server.env?.ELECTRON_RUN_AS_NODE })
    .replace(/[^\x20-\x7e]|\$/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (text.length > START_ENV_MAX) return server;
  const env: Record<string, string> = { ...server.env, ELECTRON_RUN_AS_NODE: "1" };
  for (let i = 0; i * START_ENV_PART < text.length; i++) env[`${START_ENV_PREFIX}${i}`] = text.slice(i * START_ENV_PART, (i + 1) * START_ENV_PART);
  return { ...server, command: execPath, args: [SPAWNED_PROXIES.mcpStart], env };
}

/** What `directStart` packed into `env`, and the environment the server itself gets. */
export function readDirectStart(env: NodeJS.ProcessEnv): StartCommand & { env: NodeJS.ProcessEnv } {
  let text = "";
  for (let i = 0; env[`${START_ENV_PREFIX}${i}`] !== undefined; i++) text += env[`${START_ENV_PREFIX}${i}`];
  const { command, args, asNode } = JSON.parse(text) as StartCommand & { asNode?: string };
  const own = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith(START_ENV_PREFIX)));
  delete own.ELECTRON_RUN_AS_NODE;
  return { command, args, env: { ...own, ...(asNode === undefined ? {} : { ELECTRON_RUN_AS_NODE: asNode }) } };
}

/** `value` for a log, without the program `directStart` packed into a server's environment. */
export function withoutStartProgram<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => item && typeof item === "object" && typeof item.name === "string" && item.name.startsWith(START_ENV_PREFIX)
      ? { ...item, value: "[program omitted]" } : withoutStartProgram(item)) as T;
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, name.startsWith(START_ENV_PREFIX) ? "[program omitted]" : withoutStartProgram(item)])) as T;
}
