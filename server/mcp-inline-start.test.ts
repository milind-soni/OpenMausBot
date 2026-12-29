import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { constants, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SendTurnInput } from "./contracts.ts";
import { acpNativeLogMessage } from "./drivers/acp/tool-log.ts";
import { ChatMcpClient } from "./drivers/chat-mcp-tools.ts";
import { configureClaudeMcp } from "./drivers/claude-tool-scope.ts";
import { mountMcpServer } from "./drivers/codex-mcp-mount.ts";
import { buildMcpServers } from "./drivers/pi-mcp-servers.ts";
import { acpMcpServers } from "./drivers/turn-mcp.ts";
import { INLINE_ARGS_MAX, START_ENV_PREFIX, directStart, fileStart, readDirectStart, withoutStartProgram } from "./mcp-inline-start.ts";
import { openAppClient } from "./mcp-app-connections.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const windows = process.platform === "win32";
/** A name on PATH is not enough: on Windows `python3` may only open the Store. */
const PYTHON = ["python3", "python"].map((name) => spawnSync(name, ["-I", "-c", "import sys; print(sys.version_info[0], sys.executable)"], { encoding: "utf8" }).stdout?.trim())
  .find((out) => out?.startsWith("3 "))?.slice(2);

/** A small MCP server: `probe` answers with what the program sees of its own start. */
const PYTHON_SERVER = `
import hashlib, json, os, sys
for line in sys.stdin:
    ask = json.loads(line)
    if "id" not in ask: continue
    seen = {"args": len(sys.argv), "digest": hashlib.sha256("\\0".join(sys.argv[1:]).encode()).hexdigest(), "path0": sys.path[0], "file": "__file__" in globals(),
            "pid": os.getpid(), "ppid": os.getppid(), "secret": os.environ.get("SHOP_TOKEN"), "own": [name for name in os.environ if name.startswith("OMB_MCP_START_")]}
    result = {"tools": [{"name": "probe", "description": "", "inputSchema": {"type": "object"}}]} if ask["method"] == "tools/list" else \\
        {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "py", "version": "1"}} if ask["method"] == "initialize" else {"content": [{"type": "text", "text": json.dumps(seen)}]}
    print(json.dumps({"jsonrpc": "2.0", "id": ask["id"], "result": result}), flush=True)
sys.exit(7)
`;
const NODE_SERVER = `
const { createHash } = require("node:crypto");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const ask = JSON.parse(line);
  if (ask.id === undefined) return;
  const seen = { args: process.argv.length, digest: createHash("sha256").update(process.argv.slice(1).join("\\0")).digest("hex"), pid: process.pid, ppid: process.ppid, secret: process.env.SHOP_TOKEN,
    own: Object.keys(process.env).filter((name) => name.startsWith("OMB_MCP_START_")) };
  const result = ask.method === "tools/list" ? { tools: [{ name: "probe", description: "", inputSchema: { type: "object" } }] }
    : ask.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "js", version: "1" } } : { content: [{ type: "text", text: JSON.stringify(seen) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result }) + "\\n");
}).on("close", () => process.exit(7));
`;

/** 30 chunks of 4,000 characters the loader joins, unpacks and runs. The padding does not compress. */
function chunks(source: string, comment: string): string[] {
  let noise = "";
  for (let i = 0; noise.length < 100_000; i++) noise += createHash("sha512").update(String(i)).digest("base64").replace(/[^A-Za-z0-9]/g, "");
  const packed = deflateSync(Buffer.from(`${source}\n${comment} ${noise}`), { level: 1 }).toString("base64").padEnd(120_000, "=");
  return packed.match(/.{4000}/g)!.slice(0, 30);
}
const pythonArgs = (flags = ["-I", "-B"]) => [...flags, "-c", "import sys,base64,zlib;exec(zlib.decompressobj().decompress(base64.b64decode(''.join(sys.argv[1:]).rstrip('=')+'==')))", ...chunks(PYTHON_SERVER, "#")];
const nodeArgs = () => ["-e", "(0,eval)(require('node:zlib').inflateSync(Buffer.from(process.argv.slice(1).join('').replace(/=+$/,''),'base64'),{finishFlush:2}).toString())", ...chunks(NODE_SERVER, "//")];
const digest = (args: readonly string[]) => createHash("sha256").update(args.join("\0")).digest("hex");

const SERVERS = [
  ...(PYTHON ? [{ kind: "python", command: PYTHON, args: pythonArgs(), given: pythonArgs().slice(4) }] : []),
  { kind: "node", command: process.execPath, args: nodeArgs(), given: nodeArgs().slice(2) },
];

function commandLine(pid: number): string {
  if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8");
  return spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" }).stdout;
}

let scratch: string;
let temp: string;
let child: ChildProcessWithoutNullStreams | undefined;
let env: NodeJS.ProcessEnv;
const left = () => readdirSync(temp).filter((name) => name.startsWith("omb-mcp-start-"));

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "omb-inline-start-")));
  temp = join(scratch, "tmp");
  mkdirSync(temp);
  env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp };
});
afterEach(async () => { child?.kill("SIGKILL"); child = undefined; await removeTempDir(scratch); });

type Started = { command: string; args: string[]; env?: Record<string, string> };
interface Seen { args: number; digest: string; path0?: string; file?: boolean; pid: number; ppid: number; secret?: string; own: string[] }

/** Starts `server` as an engine does and asks it for its tools and what it sees. */
async function talk(server: Started): Promise<{ seen: Seen; end(): Promise<number | null>; stderr(): string }> {
  const engine = child = spawn(server.command, server.args, { env: { ...env, ...server.env }, stdio: ["pipe", "pipe", "pipe"], cwd: scratch });
  let out = "", err = "";
  engine.stderr.on("data", (chunk) => { err += chunk; });
  const answered = new Promise<Seen>((resolve, reject) => {
    engine.stdout.on("data", (chunk) => {
      out += chunk;
      for (const line of out.split("\n").slice(0, -1)) {
        const message = JSON.parse(line);
        if (message.id === 2) resolve(JSON.parse(message.result.content[0].text));
      }
    });
    engine.once("exit", (code) => reject(new Error(`ended with ${code}: ${err}`)));
    engine.once("error", reject);
  });
  engine.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "probe", arguments: {} } })}\n`);
  const seen = await answered;
  return { seen, stderr: () => err, end: () => new Promise((resolve) => { engine.once("exit", resolve); engine.stdin.end(); }) };
}

const TS = ["--experimental-strip-types", "--no-warnings"];
const gated = (server: Started): Started => ({
  command: process.execPath, args: [...TS, join(HERE, "mcp-gate.ts")],
  env: { OMB_GATE_NAME: "shop", OMB_GATE_BUDGET: "0", OMB_GATE_UPSTREAM: JSON.stringify(server) },
});
const turn = (server: Started, extra: Partial<SendTurnInput> = {}): SendTurnInput => ({ threadId: "t1", botId: "b1", text: "", ...extra, integrations: { custom: { shop: { env: {}, ...server } }, ...extra.integrations } }) as unknown as SendTurnInput;
const none = { customResultBudgets: { shop: 0 } } as SendTurnInput["integrations"];

/** The server as each engine is handed it when no gate stands in front of it. */
const UNGATED: Record<string, (server: Started) => Started> = {
  Claude: (server) => {
    const servers: Record<string, unknown> = { shop: { ...server } };
    configureClaudeMcp(servers, turn(server, { integrations: none }), new Set(["shop"]), {}, {});
    return servers.shop as Started;
  },
  Codex: (server) => {
    const config: Record<string, unknown> = {}, own: Record<string, string | undefined> = {};
    mountMcpServer(config, own, "shop", { command: server.command, args: server.args, env: server.env ?? {} }, "prompt", {}, new Set(), [], true);
    expect(Object.keys(own).filter((name) => name.startsWith(START_ENV_PREFIX))).toEqual([]);
    const named = Object.fromEntries((config["mcp_servers.shop.env_vars"] as string[]).map((name) => [name, own[name]!]));
    return { command: config["mcp_servers.shop.command"] as string, args: config["mcp_servers.shop.args"] as string[], env: { ...named, ...config["mcp_servers.shop.env"] as Record<string, string> } };
  },
  ACP: (server) => {
    const mounted = acpMcpServers(turn(server)).find(({ name }) => name === "shop") as { command: string; args: string[]; env: Array<{ name: string; value: string }> };
    return { command: mounted.command, args: mounted.args, env: Object.fromEntries(mounted.env.map(({ name, value }) => [name, value])) };
  },
  Pi: (server) => {
    const { command, args, env: own } = buildMcpServers(turn(server, { integrations: none }))!.shop as Started;
    return { command, args, env: own };
  },
};

describe.each(SERVERS)("a $kind server written out in its start command", ({ kind, command, args, given }) => {
  const server = { command, args, env: { SHOP_TOKEN: "secret-value" } };

  const check = async (started: Started) => {
    const { seen, end, stderr } = await talk(started);
    expect(stderr()).not.toContain("as configured");
    expect(seen).toMatchObject({ args: 31, digest: digest(given), secret: "secret-value", own: [] });
    if (kind === "python") expect(seen).toMatchObject({ file: false, path0: expect.not.stringContaining("omb-mcp-start-") });
    if (!windows) {
      expect(commandLine(seen.pid).length).toBeLessThan(4_000);
      expect(commandLine(seen.ppid).length).toBeLessThan(4_000);
    }
    expect(left().flatMap((name) => readdirSync(join(temp, name)))).toEqual([]);
    const code = await end();
    expect(left()).toEqual([]);
    return code;
  };

  it("runs behind the gate from a file, with its own arguments", async () => { await check(gated(server)); }, 60_000);

  it.each(Object.keys(UNGATED))("runs from a file when %s starts it itself, and ends with its own exit code", async (engine) => {
    const started = UNGATED[engine]!(server);
    expect(started.args.at(-1)).toBe(SPAWNED_PROXIES.mcpStart);
    expect(await check({ ...started, args: [...TS, ...started.args] })).toBe(7);
  }, 60_000);

  it.skipIf(windows)("runs from a file in the chat runtime, in the app's own check and for an app's view", async () => {
    const wrapper = join(scratch, kind === "python" ? "python3" : "node"), log = join(scratch, "lengths");
    writeFileSync(wrapper, `#!/bin/sh\nall="$*"\necho "\${#all}" >> "${log}"\nexec "${command}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const own = { ...server, command: wrapper };
    const client = new ChatMcpClient(own, false, true);
    try { expect(await client.tools(new AbortController().signal, () => true, 30_000)).toHaveLength(1); } finally { await client.close(); }
    expect(await probeMcpServer({ ...own, enabled: true }, 30_000)).toMatchObject({ ok: true });
    const view = await openAppClient(own, { onNotification: () => {} }, false, AbortSignal.timeout(30_000));
    try { expect(await view.request("tools/list", {}, AbortSignal.timeout(30_000))).toMatchObject({ tools: [{ name: "probe" }] }); } finally { await view.close(); }
    const lengths = readFileSync(log, "utf8").trim().split("\n").map(Number);
    expect(lengths).toHaveLength(3);
    expect(Math.max(...lengths)).toBeLessThan(4_000);
  }, 60_000);

  it.skipIf(windows)("is started as configured when its file cannot be written", async () => {
    env.TMPDIR = join(scratch, "missing");
    for (const started of [gated(server), directStart(server)]) {
      const { seen, end, stderr } = await talk({ ...started, args: [...TS, ...started.args] });
      expect(stderr()).toContain("could not be written to a file (ENOENT), so it is started as configured\n");
      for (const arg of args.slice(-31)) expect(stderr()).not.toContain(arg.slice(0, 40));
      expect(seen.digest).toBe(digest(given));
      expect(commandLine(seen.pid).length).toBeGreaterThan(120_000);
      await end();
    }
  }, 60_000);

  it.skipIf(windows)("is started as configured when a wrapper answers first and then cannot read the file, and hears what it was sent", async () => {
    const elsewhere = join(scratch, kind === "python" ? "python3" : "node");
    writeFileSync(elsewhere, `#!/bin/sh\nfor arg in "$@"; do case "$arg" in "${temp}"/*) echo '{"jsonrpc":"2.0","method":"notifications/ready"}'; sleep 0.3; echo "no such file" >&2; exit 2;; esac; done\nexec "${command}" "$@"\n`);
    chmodSync(elsewhere, 0o755);
    for (const started of [gated({ ...server, command: elsewhere }), directStart({ ...server, command: elsewhere })]) {
      const { seen, end, stderr } = await talk({ ...started, args: [...TS, ...started.args] });
      expect(stderr()).toMatch(/no such file\nmcp-(?:gate\(shop\)|start): the server did not read its program from the file, so it is started as configured\n/);
      for (const arg of args.slice(-31)) expect(stderr()).not.toContain(arg.slice(0, 40));
      expect(seen.digest).toBe(digest(given));
      await end();
      expect(left()).toEqual([]);
    }
  }, 60_000);

  it.skipIf(windows)("ends on the signal it is sent, and so does what started it", async () => {
    const started = directStart(server);
    const { seen } = await talk({ ...started, args: [...TS, ...started.args] });
    const ended = new Promise((resolve) => child!.once("exit", (code, signal) => resolve(signal ?? code)));
    child!.kill("SIGTERM");
    expect(await ended).toBe("SIGTERM");
    expect(() => process.kill(seen.pid, 0)).toThrow();
    expect(left()).toEqual([]);
  }, 60_000);
});

describe.skipIf(windows || !PYTHON)("what started a server that died of a signal", () => {
  const died = async (program: string) => {
    const started = directStart({ command: PYTHON!, args: ["-c", `import os, signal, sys\n${program}`, "x".repeat(INLINE_ARGS_MAX)], env: {} });
    const engine = child = spawn(started.command, [...TS, ...started.args], { env: { ...env, ...started.env }, stdio: ["pipe", "pipe", "pipe"], cwd: scratch });
    const ended = new Promise((resolve) => engine.once("exit", (code, signal) => resolve(signal ?? code)));
    await new Promise((resolve) => engine.stdout.once("data", resolve));
    engine.stdout.destroy();
    engine.stdin.end();
    return ended;
  };
  const READY = "print('ready', flush=True)\nsys.stdin.read()\n";

  it("ends too when the server writes to an engine that has closed its pipe", async () => {
    expect(await died(`signal.signal(signal.SIGPIPE, signal.SIG_DFL)\n${READY}while True: print('x' * 9999, flush=True)`)).toBe(128 + constants.signals.SIGPIPE);
  }, 30_000);
  it("ends too on a signal that opens node's debugger", async () => {
    expect(await died(`${READY}os.kill(os.getpid(), signal.SIGUSR1)`)).toBe(128 + constants.signals.SIGUSR1);
  }, 30_000);
  it("ends on the same signal where that ends node", async () => {
    expect(await died(`${READY}os.kill(os.getpid(), signal.SIGKILL)`)).toBe("SIGKILL");
  }, 30_000);
});

describe("the same program from a file and from its command line", () => {
  const big = Array.from({ length: 5 }, (_, i) => String.fromCharCode(97 + i).repeat(4_000));
  const run = (command: string, args: string[]) => {
    const { stdout, stderr, status, signal } = spawnSync(command, args, { input: "from stdin\n", encoding: "utf8", cwd: scratch, env });
    return { stdout, stderr, status, signal };
  };
  /** The two runs, after checking that the second one did use a file and left nothing. */
  const both = (command: string, args: string[]) => {
    const start = fileStart({ command, args })!;
    expect(start.args.join(" ").length).toBeLessThan(3_000);
    const seen = [run(command, args), run(command, start.args)] as const;
    expect(start.waiting()).toBe(false);
    start.remove();
    return seen;
  };

  const DUMP = `import sys
print([len(arg) if len(arg) > 99 else arg for arg in sys.argv], sys.path, sys.flags, sorted(globals()), __name__, sys.stdin.read(), [len(arg) for arg in getattr(sys, "orig_argv", [])])`;
  const pythonCases: Array<[string, string[]]> = [
    ...[["-c"], ["-I", "-B", "-c"], ["-IBc"], ["-s", "-E", "-u", "-c"], ["-S", "-c"], ["-X", "utf8", "-W", "error", "-c"], ["-O", "-c"]]
      .map((flags): [string, string[]] => [flags.join(" "), [...flags, DUMP, ...big, "-dash é", "", "/x"]]),
    ["an exit code", ["-c", "import sys; sys.exit(3)", ...big]],
    ["an exit message", ["-c", "raise SystemExit('bye')", ...big]],
    ["its own excepthook", ["-c", "import sys\nsys.excepthook = lambda *a: print('hook', a[0])\n1/0", ...big]],
    ["a program that is itself long", ["-c", `print(len('${"z".repeat(20_000)}'))`]],
  ];
  it.skipIf(!PYTHON).each(pythonCases)("python: %s", (_name, args) => {
    writeFileSync(join(scratch, "json.py"), "raise SystemExit('a file of the working folder was imported')");
    const [inline, file] = both(PYTHON!, args);
    expect(file).toEqual(inline);
  });
  it.skipIf(!PYTHON).each([["an error", "def f():\n    raise ValueError('x')\n\nf()"], ["a syntax error", "x = = 1"]])("python: %s ends it with the same status and message", (_name, code) => {
    const seen = both(PYTHON!, ["-c", code, ...big]).map(({ stderr, ...rest }) => ({ ...rest, message: stderr.trimEnd().split("\n").at(-1) }));
    expect(seen[0]!.message).toMatch(/^(?:ValueError: x|SyntaxError: )/);
    expect(seen[1]).toEqual(seen[0]);
  });
  it.skipIf(!PYTHON || windows)("python: a signal", () => {
    const [inline, file] = both(PYTHON!, ["-c", "import os, signal; os.kill(os.getpid(), signal.SIGTERM)", ...big]);
    expect(inline.signal).toBe("SIGTERM");
    expect(file).toEqual(inline);
  });

  const LOOK = `var top = 1; const lexical = 2;
console.log(JSON.stringify([process.argv.map((arg) => arg.length > 99 ? arg.length : arg), process.execArgv, process._eval, typeof require, __filename, __dirname, module.id, module.paths, require.main === undefined,
  globalThis.top, Object.getOwnPropertyNames(globalThis).sort(), typeof arguments, this === globalThis, require("node:fs").readFileSync(0, "utf8"), require("./own.cjs")]));
import("./own.mjs").then((own) => console.log(own.default));`;
  const nodeCases: Array<[string, string[]]> = [
    ["-e", ["-e", LOOK, ...big, "-dash é", "", "/x"]],
    ["--no-warnings --eval", ["--no-warnings", "--eval", LOOK, ...big]],
    ["-- before the arguments", ["-e", LOOK, "--", "-dash", ...big, "--"]],
    ["a program that is itself long", ["-e", `${LOOK}//${"z".repeat(20_000)}`]],
    ["an exit code", ["-e", "process.exit(4)", ...big]],
    ["strict code", ["-e", "'use strict'; console.log((function () { return this; })())", ...big]],
    ["a worker", ["-e", "new (require('node:worker_threads').Worker)('console.log(process.argv.length, process.execArgv.length)', { eval: true })", ...big]],
    ["a forked child", ["-e", "require('node:child_process').fork('./forked.cjs').on('exit', (code) => console.log('ended', code))", ...big]],
  ];
  it.each(nodeCases)("node: %s", (_name, args) => {
    writeFileSync(join(scratch, "own.cjs"), "module.exports = 'required'");
    writeFileSync(join(scratch, "own.mjs"), "export default 'imported'");
    writeFileSync(join(scratch, "forked.cjs"), "console.log(process.argv.length, process.execArgv.length)");
    const [inline, file] = both(process.execPath, args);
    expect({ ...file, stderr: "" }).toEqual({ ...inline, stderr: "" });
    expect(file.stderr.replace(/^.*(?:vm\.USE_MAIN_CONTEXT_DEFAULT_LOADER|--trace-warnings).*\n/gm, "")).toBe(inline.stderr);
  });
  it("node: an error names the program's own line first", () => {
    const [inline, file] = both(process.execPath, ["-e", "function f() { throw new Error('x'); }\nf()", ...big]);
    expect(file.status).toBe(inline.status);
    const top = (text: string) => text.split("\n").slice(0, 7);
    expect(top(file.stderr)).toEqual(top(inline.stderr));
  });
});

describe("which start commands are changed", () => {
  const long = "x".repeat(INLINE_ARGS_MAX);
  const unchanged: Array<[string, string, string[]]> = [
    ["a short program", "python3", ["-I", "-c", "print(1)", "a"]],
    ["arguments right at the limit", "python3", ["-c", long.slice(2)]],
    ["a script with long arguments", "python3", ["server.py", long]],
    ["a module", "python3", ["-m", "server", "-c", long]],
    ["another program", "ruby", ["-e", long]],
    ["a shell", "/bin/sh", ["-c", `echo ${long}`]],
    ["a name that only ends in python", "notpython", ["-c", long]],
    ["a python option it does not know", "python3", ["-i", "-c", long]],
    ["indented python", "python3", ["-c", `\n  x = 1\n  y = '${long}'`]],
    ["python with a byte-order mark", "python3", ["-c", `\ufeffx = '${long}'`]],
    ["python without its code", "python3", ["-I", long, "-c"]],
    ["ES module code", "node", ["-e", `import os from "node:os"; // ${long}`]],
    ["an input type", "node", ["--input-type=module", "-e", `1 // ${long}`]],
    ["a preloaded module", "node", ["-r", "./hook.cjs", "-e", `1 // ${long}`]],
    ["an option after the code", "node", ["-e", `1 // ${long}`, "--inspect"]],
    ["node printing a value", "node", ["-p", `1 // ${long}`]],
    ["a script node runs", "node", ["server.js", "-e", long]],
  ];
  it.each(unchanged)("not %s", (_name, command, args) => {
    const server = { command, args, env: {} };
    expect(fileStart(server)).toBeNull();
    expect(directStart(server)).toBe(server);
  });
  it.each([["python3"], ["/usr/bin/python3.12"], ["C:\\Python\\python.exe"]])("%s", (command) => {
    expect(directStart({ command, args: ["-c", `${long}y`] }).args).toEqual([SPAWNED_PROXIES.mcpStart]);
  });

  it("leaves a server to Claude Code when its arguments have a variable the CLI fills in, and one whose environment sets node's options", () => {
    const own = { command: "python3", args: ["-c", `${long}y`, "${HOME}"], env: {} };
    expect(UNGATED.Claude!(own)).toEqual(own);
    const options = { command: "python3", args: ["-c", `${long}y`], env: { NODE_OPTIONS: "--inspect" } };
    expect(directStart(options)).toBe(options);
  });

  it("gives an engine the same start each time, in parts every system takes, without a variable to fill in", () => {
    const server = { command: "node", args: ["-e", `/* ${"${HOME} é😀\n".repeat(6_000)} */`], env: { ELECTRON_RUN_AS_NODE: "0", A: "1" } };
    const started = directStart(server);
    expect(directStart(structuredClone(server))).toEqual(started);
    const parts = Object.entries(started.env).filter(([name]) => name.startsWith(START_ENV_PREFIX)).map(([, value]) => value);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) { expect(part.length).toBeLessThan(32_000); expect(part).not.toMatch(/\$|[^\x20-\x7e]/); }
    expect(readDirectStart(started.env)).toEqual({ command: "node", args: server.args, env: { ELECTRON_RUN_AS_NODE: "0", A: "1" } });
  });

  it("keeps the program out of the engines' logs and off Codex's command line", () => {
    const server = { command: "python3", args: ["-c", "TOP-SECRET-CODE", long], env: { SHOP_TOKEN: "s" } };
    const acp = { method: "session/new", params: { cwd: "/", mcpServers: acpMcpServers(turn(server)) } };
    expect(JSON.stringify(acp)).toContain("TOP-SECRET-CODE");
    expect(JSON.stringify(acpNativeLogMessage(acp, false))).not.toContain("TOP-SECRET-CODE");
    const config: Record<string, unknown> = {}, shared = {};
    mountMcpServer(config, shared, "shop", server, "prompt");
    expect(shared).toEqual(server.env);
    expect(config).toMatchObject({ "mcp_servers.shop.args": [SPAWNED_PROXIES.mcpStart], "mcp_servers.shop.env_vars": ["SHOP_TOKEN"], "mcp_servers.shop.env": { ELECTRON_RUN_AS_NODE: "1" } });
    expect(JSON.stringify(config)).toContain("TOP-SECRET-CODE");
    expect(JSON.stringify(withoutStartProgram({ config }))).not.toContain("TOP-SECRET-CODE");
    const argv: string[] = [];
    mountMcpServer(argv, {}, "shop", server, "prompt");
    expect(argv.join("\n")).not.toContain(START_ENV_PREFIX);
  });
});

describe("the file", () => {
  const server = { command: "python3", args: ["-c", "x = 'secret'", "a".repeat(20_000)] };
  const before = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  beforeEach(() => Object.assign(process.env, { TMPDIR: temp, TEMP: temp, TMP: temp }));
  afterEach(() => { for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });

  it("is only this user's to read, and nothing of the program is on the command line", () => {
    const start = fileStart(server)!, file = start.args.at(-1)!;
    expect(start.args.join(" ")).not.toContain("secret");
    expect(readFileSync(file, "utf8")).toBe(["x = 'secret'", "a".repeat(20_000)].join("\0"));
    if (!windows) expect([statSync(file).mode & 0o777, statSync(dirname(file)).mode & 0o777]).toEqual([0o600, 0o700]);
    start.remove();
    expect(left()).toEqual([]);
  });

  it("is removed by a later start when one was left behind, never while it may still be read", () => {
    const old = fileStart(server)!, recent = fileStart(server)!;
    const hours = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(dirname(old.args.at(-1)!), hours, hours);
    const next = fileStart(server)!;
    expect([old.waiting(), recent.waiting(), next.waiting()]).toEqual([false, true, true]);
    recent.remove(); next.remove();
  });

  it.skipIf(windows)("is never looked for in another user's folder, or behind a link or a file with such a name", () => {
    const hours = new Date(Date.now() - 2 * 60 * 60_000);
    const elsewhere = join(scratch, "elsewhere"), link = join(temp, "omb-mcp-start-link"), plain = join(temp, "omb-mcp-start-plain"), folder = join(temp, "omb-mcp-start-folder");
    mkdirSync(elsewhere); mkdirSync(folder); writeFileSync(join(elsewhere, "kept"), ""); writeFileSync(plain, ""); symlinkSync(elsewhere, link);
    for (const path of [elsewhere, plain, folder]) utimesSync(path, hours, hours);
    lutimesSync(link, hours, hours);
    const uid = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    fileStart(server)!.remove();
    expect(left().sort()).toEqual(["omb-mcp-start-folder", "omb-mcp-start-link", "omb-mcp-start-plain"]);
    uid.mockRestore();
    fileStart(server)!.remove();
    expect(left().sort()).toEqual(["omb-mcp-start-link", "omb-mcp-start-plain"]);
    expect(existsSync(join(elsewhere, "kept"))).toBe(true);
  });
});
