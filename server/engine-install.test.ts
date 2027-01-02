import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientInstall, type StandaloneRelease } from "./contracts.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { enginesBinDir, enginesPrefix, installNpmEngine, npmEnvironment, npmPackageOf, registerEnginesBinDir, runNpm, serverInstallFor, standaloneEnginePath } from "./engine-install.ts";
import { standaloneEngineDir, standalonePlatformKey } from "./engine-standalone.ts";
import { augmentedPath, findCliCandidates, registerPathDir, resetPathCache, resetPathCacheForTests } from "./env-path.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import * as procs from "./procs.ts";

// A stand-in npm: records its arguments, honours --prefix, and behaves per
// FAKE_NPM_MODE. Nothing reaches a registry or the network.
// CommonJS on purpose: an extensionless shebang script parses as CJS, which
// skips the ESM-detection reparse and lets the stubborn-mode trap below arm
// itself before anything slower (requires, log writes) can delay boot.
const FAKE_NPM = `#!/usr/bin/env node
if (process.env.FAKE_NPM_MODE === 'stubborn') process.on('SIGTERM', () => {});
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const mode = process.env.FAKE_NPM_MODE || 'ok';
appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify({ args, cwd: process.cwd(), secret: process.env.XAI_API_KEY ?? null }) + '\\n');
if (mode === 'fail') { console.error('npm ERR! code E404\\nnpm ERR! 404 Not Found - registry-token-fixture'); process.exit(1); }
if (mode === 'hang' || mode === 'stubborn') { setInterval(() => {}, 1000); }
else {
  const prefix = args[args.indexOf('--prefix') + 1];
  // Like a broken npm install: exit 0 having dropped the platform package, so the
  // launcher is there but cannot start. 'broken-once' does it on run one only.
  const runs = readFileSync(process.env.FAKE_NPM_LOG, 'utf8').trim().split('\\n').length;
  const broken = mode === 'broken' || (mode === 'broken-once' && runs === 1);
  if (mode !== 'no-bin' && process.platform === 'win32') {
    writeFileSync(join(prefix, 'fakebin.js'), (process.env.FAKE_BIN_LOG ? 'require("node:fs").appendFileSync(process.env.FAKE_BIN_LOG, "run\\\\n");\\n' : '') + (broken ? "throw new Error('Missing optional dependency fake-engine-platform.');\\n" : "console.log('fixture');\\n"));
    writeFileSync(join(prefix, 'fakebin.cmd'), '@echo off\\r\\nnode "%~dp0\\\\fakebin.js" %*\\r\\n');
  } else if (mode !== 'no-bin') {
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    writeFileSync(join(prefix, 'bin', 'fakebin'), broken
      ? '#!/bin/sh\\n[ -n "$FAKE_BIN_LOG" ] && echo run >> "$FAKE_BIN_LOG"\\necho "fakebin.js:1" >&2\\necho "Error: Missing optional dependency fake-engine-platform." >&2\\nexit 1\\n'
      : '#!/bin/sh\\n[ -n "$FAKE_BIN_LOG" ] && echo run >> "$FAKE_BIN_LOG"\\necho fixture\\n', { mode: 0o755 });
  }
  if (mode === 'slow') setTimeout(() => process.exit(0), 300); else process.exit(0);
}
`;

/** Put the stand-in npm in `dir`: a shebang script, or on Windows the
 * `.cmd` shim npm itself would write, which spawnCli resolves to Node. */
function writeFakeNpm(dir: string): void {
  if (process.platform === "win32") {
    writeFileSync(join(dir, "npm.js"), FAKE_NPM);
    writeFileSync(join(dir, "npm.cmd"), '@echo off\r\nnode "%~dp0\\npm.js" %*\r\n');
    return;
  }
  writeFileSync(join(dir, "npm"), FAKE_NPM, { mode: 0o755 });
  chmodSync(join(dir, "npm"), 0o755);
}

/** A scratch data dir and a PATH holding only the stand-in npm. */
function useFakeNpm() {
  const ctx = { scratch: "", binDir: "", base: "" };
  let originalPath: string | undefined;
  beforeEach(() => {
    ctx.scratch = mkdtempSync(join(tmpdir(), "omb-engine-install-"));
    ctx.binDir = join(ctx.scratch, "fake-path");
    ctx.base = join(ctx.scratch, "data");
    mkdirSync(ctx.binDir);
    if (process.platform !== "win32") symlinkSync(process.execPath, join(ctx.binDir, "node"));
    writeFakeNpm(ctx.binDir);
    originalPath = process.env.PATH;
    process.env.PATH = ctx.binDir;
    process.env.FAKE_NPM_LOG = join(ctx.scratch, "calls.jsonl");
    delete process.env.FAKE_NPM_MODE;
    resetPathCacheForTests();
  });
  afterEach(async () => {
    process.env.PATH = originalPath;
    delete process.env.FAKE_NPM_LOG;
    delete process.env.FAKE_NPM_MODE;
    resetPathCacheForTests();
    await removeTempDir(ctx.scratch);
  });
  const calls = () => readFileSync(join(ctx.scratch, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; cwd: string; secret: string | null });
  return { ctx, calls };
}

describe("npm package detection", () => {
  it("reads only a plain npm one-liner", () => {
    expect(npmPackageOf({ command: { linux: "npm install -g @anthropic-ai/claude-code" } })).toBe("@anthropic-ai/claude-code");
    expect(npmPackageOf({ command: { darwin: "npm install -g mmx-cli" } })).toBe("mmx-cli");
    expect(npmPackageOf({ command: { linux: "curl -fsSL https://x.ai/cli/install.sh | bash" } })).toBeNull();
    expect(npmPackageOf({ command: { linux: "npm install -g codex; rm -rf /" } })).toBeNull();
    expect(npmPackageOf({ command: { linux: "npm install -g ../evil" } })).toBeNull();
    expect(npmPackageOf(undefined)).toBeNull();
  });

  it("lays the prefix out per platform", () => {
    expect(enginesBinDir("/data", "linux")).toBe(join("/data", "tools", "npm", "bin"));
    expect(enginesBinDir("/data", "win32")).toBe(enginesPrefix("/data"));
  });
});

describe("checking the installed command starts", () => {
  const { ctx, calls } = useFakeNpm();

  const binRuns = () => { try { return readFileSync(join(ctx.scratch, "bin-runs.log"), "utf8").trim().split("\n").filter(Boolean).length; } catch { return 0; } };

  it("installs again when npm left a command that does not start", async () => {
    process.env.FAKE_NPM_MODE = "broken-once";
    process.env.FAKE_BIN_LOG = join(ctx.scratch, "bin-runs.log");
    try {
      await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" });
    } finally { delete process.env.FAKE_BIN_LOG; }
    expect(binRuns()).toBe(2);
    expect(calls()).toHaveLength(2);
    for (const call of calls()) expect(call.args).toContain("--include=optional");
  });

  it("reports a command that still does not start, in its own words", async () => {
    process.env.FAKE_NPM_MODE = "broken";
    const failure = await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" }).catch((error: Error) => error.message);
    expect(failure).toContain("`fakebin` does not start: Error: Missing optional dependency fake-engine-platform.");
    expect(failure).toContain("install again from Settings");
    expect(calls()).toHaveLength(2);
  });

  it("starts neither the command nor a second install once the engine is disabled", async () => {
    process.env.FAKE_NPM_MODE = "broken-once";
    process.env.FAKE_BIN_LOG = join(ctx.scratch, "bin-runs.log");
    let failure: string;
    try {
      failure = await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin", stopped: () => true }).then(() => "", (error: Error) => error.message);
    } finally { delete process.env.FAKE_BIN_LOG; }
    expect(failure).toContain("was disabled during the install");
    expect(binRuns()).toBe(0);
    expect(calls()).toHaveLength(1);
  });
});

describe.skipIf(process.platform === "win32")("installing with npm", () => {
  const { ctx, calls } = useFakeNpm();

  it("installs into the app's prefix with a fixed argument list and no workspace credentials", async () => {
    expect(serverInstallFor({ command: { linux: "npm install -g fake-engine" } })).toEqual({ package: "fake-engine" });
    registerPathDir(enginesBinDir(ctx.base));
    await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin", env: { ...process.env, XAI_API_KEY: "workspace-secret" } });
    expect(calls()).toHaveLength(1);
    expect(calls()[0]!.args).toEqual(["install", "-g", "--prefix", enginesPrefix(ctx.base), "--loglevel=error", "--include=optional", "--allow-scripts=fake-engine", "fake-engine@latest"]);
    // The child reports its cwd resolved; macOS puts the temp dir under /private.
    expect(realpathSync(calls()[0]!.cwd)).toBe(realpathSync(enginesPrefix(ctx.base)));
    expect(calls()[0]!.secret).toBeNull();
    expect(realpathSync(findCliCandidates("fakebin")[0]!)).toBe(realpathSync(join(enginesBinDir(ctx.base), "fakebin")));
    expect(augmentedPath().split(delimiter)[0]).toBe(enginesBinDir(ctx.base));
  });

  it("coalesces concurrent clicks into one npm run", async () => {
    process.env.FAKE_NPM_MODE = "slow";
    await Promise.all([installNpmEngine("fake-engine", { baseDir: ctx.base }), installNpmEngine("fake-engine", { baseDir: ctx.base })]);
    expect(calls()).toHaveLength(1);
  });

  it("reports a failed install with npm's last lines, and a package that provides no command", async () => {
    process.env.FAKE_NPM_MODE = "fail";
    const failure = await installNpmEngine("fake-engine", { baseDir: ctx.base }).catch((error: Error) => error.message);
    expect(failure).toContain("could not install fake-engine");
    expect(failure).toContain("404 Not Found");
    process.env.FAKE_NPM_MODE = "no-bin";
    await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" })).rejects.toThrow("did not provide a `fakebin` command");
  });

  it("stops an install that hangs", async () => {
    process.env.FAKE_NPM_MODE = "hang";
    await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, timeoutMs: 300 })).rejects.toThrow("took too long");
  });

  it("force-stops an install that ignores TERM", async () => {
    process.env.FAKE_NPM_MODE = "stubborn";
    const stopped = vi.spyOn(procs, "killCliTree");
    try {
      // Enough headroom for the fixture's Node boot under load, so TERM
      // arrives after the trap above is armed and only KILL can finish it.
      await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, timeoutMs: 5000 })).rejects.toThrow("took too long and was stopped");
      expect(stopped.mock.calls[0]![0].signalCode).toBe("SIGKILL");
    } finally {
      stopped.mockRestore();
    }
  }, 20_000);

  it("reports an uncertain stop without waiting forever for npm close", async () => {
    process.env.FAKE_NPM_MODE = "hang";
    const kill = procs.killCliTree;
    const stopped = vi.spyOn(procs, "killCliTree").mockResolvedValue(false);
    try {
      await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, timeoutMs: 300 })).rejects.toThrow("could not be confirmed stopped");
      expect(stopped.mock.calls[0]![0].exitCode).toBeNull();
      expect(stopped.mock.calls[0]![0].signalCode).toBeNull();
    } finally {
      const children = stopped.mock.calls.map(([child]) => child);
      stopped.mockRestore();
      await Promise.all(children.map((child) => kill(child, 0)));
    }
  });

  it("says plainly when npm is missing", async () => {
    // The PATH scan also looks in standard install locations, which a test
    // cannot empty, so absence is injected at both call sites.
    expect(serverInstallFor({ command: { linux: "npm install -g fake-engine" } }, false)).toBeNull();
    mkdirSync(join(ctx.scratch, "empty"));
    await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, path: join(ctx.scratch, "empty") })).rejects.toThrow("npm is not installed");
  });
});

describe("which installer Settings offers", () => {
  const npm = { linux: "npm install -g fake-engine", darwin: "npm install -g fake-engine", win32: "npm install -g fake-engine" };
  const release = (platform: string): StandaloneRelease => ({
    name: "Fake Engine",
    engine: "fake-engine",
    version: "2.0.0",
    hosts: ["downloads.example.test"],
    assets: { [platform]: { url: "https://downloads.example.test/fake", sha256: "a".repeat(64), executableSha256: "b".repeat(64), archive: "raw", executable: "fake-engine", approxBytes: 70_000_000 } },
  });

  it("offers the vendor's own build first, and names the npm package only when npm is here", () => {
    const here = release(standalonePlatformKey());
    expect(serverInstallFor({ command: npm, needsNode: true, standalone: here }, false)).toEqual({ standalone: { version: "2.0.0", downloadBytes: 70_000_000 } });
    expect(serverInstallFor({ command: npm, needsNode: true, standalone: here }, true)).toEqual({ standalone: { version: "2.0.0", downloadBytes: 70_000_000 }, package: "fake-engine" });
  });

  it("falls back to npm only when the vendor has no build for this platform", () => {
    const elsewhere = release("plan9-x64");
    expect(serverInstallFor({ command: npm, standalone: elsewhere }, true)).toEqual({ package: "fake-engine" });
    expect(serverInstallFor({ command: npm, standalone: elsewhere }, false)).toBeNull();
  });

  it("gives Claude and Codex a terminal command that needs no Node.js, and still installs them from npm when npm is here", () => {
    for (const [install, npmPackage] of [[ClaudeDriver.install, "@anthropic-ai/claude-code"], [CodexDriver.install, "@openai/codex"]] as const) {
      expect(Object.keys(install?.command ?? {}).sort()).toEqual(["darwin", "linux", "win32"]);
      for (const command of Object.values(install?.command ?? {})) expect(command).not.toMatch(/\bnpm\b/);
      expect(install?.needsNode).toBeUndefined();
      expect(serverInstallFor(install, false)).toBeNull();
      expect(serverInstallFor(install, true)).toEqual({ package: npmPackage });
    }
  });

  it("leaves a managed engine to its own installer", () => {
    expect(serverInstallFor({ standalone: release(standalonePlatformKey()), managed: { label: "Install", downloadBytes: 1 } }, true)).toBeNull();
  });
});

describe("Node.js on Windows", () => {
  const install = { command: { linux: "npm install -g fake-engine", win32: "npm install -g fake-engine" }, needsNode: true };
  const realPlatform = process.platform;
  let scratch = "";
  let nodejs = "";

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "omb-node-windows-"));
    nodejs = join(scratch, "Program Files", "nodejs");
    mkdirSync(dirname(nodejs));
    vi.stubEnv("ProgramFiles", dirname(nodejs));
    vi.stubEnv("APPDATA", join(scratch, "Roaming"));
    vi.stubEnv("PATH", realPlatform === "win32" ? join(process.env.SystemRoot!, "System32") : join(scratch, "empty"));
    vi.stubEnv("PATHEXT", ".com;.exe;.bat;.cmd");
    Object.defineProperty(process, "platform", { value: "win32" });
    resetPathCacheForTests();
  });
  afterEach(async () => {
    Object.defineProperty(process, "platform", { value: realPlatform });
    vi.unstubAllEnvs();
    resetPathCacheForTests();
    await removeTempDir(scratch);
  });

  it("is found by the next check when it is installed while the app is open", () => {
    expect(serverInstallFor(install)).toBeNull();
    mkdirSync(nodejs);
    for (const file of ["node.exe", "npm.cmd"]) writeFileSync(join(nodejs, file), "");
    resetPathCache();
    expect(serverInstallFor(install)).toEqual({ package: "fake-engine" });
    expect(findCliCandidates("node")).toEqual([join(nodejs, "node.exe")]);
  });

  it("stays behind the copy the person's own PATH names", () => {
    const own = join(scratch, "own");
    for (const dir of [own, nodejs]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "node.exe"), "");
    }
    vi.stubEnv("PATH", own);
    resetPathCache();
    expect(findCliCandidates("node")).toEqual([join(own, "node.exe"), join(nodejs, "node.exe")]);
  });

  it.skipIf(realPlatform !== "win32")("runs the npm in that folder although the app's PATH does not name it", async () => {
    symlinkSync(dirname(process.execPath), nodejs, "junction");
    try {
      resetPathCache();
      const result = await runNpm(["--version"], npmEnvironment(), scratch, 60_000);
      expect(result.output.trim()).toMatch(/^\d+\.\d+\.\d+$/);
      expect(result.code).toBe(0);
    } finally {
      unlinkSync(nodejs);
    }
  });

  it.skipIf(realPlatform !== "win32")("shows an npm command that starts under PowerShell's default policy", () => {
    const [program] = clientInstall(install)!.command!.win32!.split(" ");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Restricted", "-Command", `${program} --version`], {
      env: { ...process.env, PATH: [dirname(process.execPath), join(process.env.SystemRoot!, "System32"), join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0")].join(delimiter) },
      encoding: "utf8", timeout: 60_000,
    });
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  }, 90_000);
});

describe.skipIf(process.platform === "win32")("app-installed engines on PATH at start-up", () => {
  let scratch = "";
  afterEach(async () => {
    resetPathCacheForTests();
    await removeTempDir(scratch);
  });

  it("puts the app's npm folder first and a checked standalone build last, behind the person's own PATH", () => {
    scratch = mkdtempSync(join(tmpdir(), "omb-engine-boot-"));
    const base = join(scratch, "data");
    const engine = standaloneEngineDir("fake-engine", base);
    const program = "#!/bin/sh\necho 2.0.0\n";
    const programSha = createHash("sha256").update(program).digest("hex");
    mkdirSync(join(engine, "2.0.0"), { recursive: true });
    mkdirSync(join(engine, "bin"));
    writeFileSync(join(engine, "2.0.0", "fake-engine"), program, { mode: 0o755 });
    linkSync(join(engine, "2.0.0", "fake-engine"), join(engine, "bin", "fake-engine"));
    writeFileSync(join(engine, "2.0.0", ".standalone-install.json"), JSON.stringify({ engine: "fake-engine", version: "2.0.0", sha256: "a".repeat(64), executable: "fake-engine", executableSha256: programSha, installedAt: 1 }));
    writeFileSync(join(engine, "current.json"), JSON.stringify({ version: "2.0.0", executable: "fake-engine", sha256: "a".repeat(64), executableSha256: programSha }));
    mkdirSync(enginesBinDir(base), { recursive: true });
    resetPathCacheForTests();
    const release: StandaloneRelease = {
      name: "Fake Engine", engine: "fake-engine", version: "2.0.0", hosts: [],
      assets: { [standalonePlatformKey()]: { url: "https://downloads.example.test/fake", sha256: "a".repeat(64), executableSha256: programSha, archive: "raw", executable: "fake-engine", approxBytes: 1 } },
    };
    registerEnginesBinDir(base, [release]);
    const path = augmentedPath().split(delimiter);
    expect(path[0]).toBe(enginesBinDir(base));
    expect(path.at(-1)).toBe(join(engine, "bin"));
  });
});

describe("PATH for an engine the app can install itself", () => {
  it("ranks the app's npm folder last, behind the person's PATH and the app's standalone copy", () => {
    const npm = enginesBinDir("/data");
    const path = [npm, "/home/ada/.local/bin", "/usr/bin", "/data/tools/standalone/opencode/bin"].join(delimiter);
    expect(standaloneEnginePath(path, "/data").split(delimiter)).toEqual(["/home/ada/.local/bin", "/usr/bin", "/data/tools/standalone/opencode/bin", npm]);
    expect(standaloneEnginePath(["/usr/bin", "/bin"].join(delimiter), "/data")).toBe(["/usr/bin", "/bin"].join(delimiter));
  });
});
