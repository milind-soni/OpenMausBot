import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  augmentedPath,
  findCliCandidates,
  findCliInNewTerminal,
  harnessHome,
  registerFallbackPathDir,
  registerPathDir,
  resetPathCache,
  resetPathCacheForTests,
  splitCliString,
  userHome,
} from "./env-path.ts";
import { resolveCli } from "./procs.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const posixIt = it.skipIf(process.platform === "win32");

describe("augmentedPath", () => {
  afterEach(() => {
    delete process.env.OMB_EXTRA_PATH;
    resetPathCacheForTests();
  });

  it("keeps the existing PATH entries first", () => {
    resetPathCacheForTests();
    const path = augmentedPath();
    const firstExisting = (process.env.PATH ?? "").split(delimiter).filter(Boolean)[0];
    // OMB_EXTRA_PATH is unset here, so the inherited PATH leads
    expect(path.split(delimiter)[0]).toBe(firstExisting);
  });

  it("prepends OMB_EXTRA_PATH and dedupes", () => {
    process.env.OMB_EXTRA_PATH = ["/tmp/omb-extra", "/tmp/omb-extra"].join(delimiter);
    resetPathCacheForTests();
    const parts = augmentedPath().split(delimiter);
    expect(parts[0]).toBe("/tmp/omb-extra");
    expect(parts.filter((p) => p === "/tmp/omb-extra")).toHaveLength(1);
  });

  posixIt("includes nvm bin dirs from the home dir, newest node first", () => {
    // setup.ts points homedir at a temp dir, so this is hermetic
    const nvm = join(homedir(), ".nvm", "versions", "node");
    mkdirSync(join(nvm, "v9.0.0", "bin"), { recursive: true });
    mkdirSync(join(nvm, "v24.2.0", "bin"), { recursive: true });
    resetPathCacheForTests();

    const parts = augmentedPath().split(delimiter);
    const v24 = parts.indexOf(join(nvm, "v24.2.0", "bin"));
    const v9 = parts.indexOf(join(nvm, "v9.0.0", "bin"));
    expect(v24).toBeGreaterThan(-1);
    expect(v9).toBeGreaterThan(-1);
    // numeric sort: v24 outranks v9 despite lexicographic order
    expect(v24).toBeLessThan(v9);
  });

  posixIt("includes a user npm prefix at ~/.npm-global/bin", () => {
    const npmGlobal = join(homedir(), ".npm-global", "bin");
    mkdirSync(npmGlobal, { recursive: true });
    resetPathCacheForTests();
    expect(augmentedPath().split(delimiter)).toContain(npmGlobal);
  });

  posixIt("makes a CLI in a known install dir spawnable despite a bare PATH", async () => {
    const bin = join(homedir(), ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, "omb-fake-cli");
    writeFileSync(fake, "#!/bin/sh\necho found-me\n");
    chmodSync(fake, 0o755);
    resetPathCacheForTests();

    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        "omb-fake-cli",
        [],
        // bare GUI-style PATH + our augmentation — the augmentation must win
        { env: { PATH: augmentedPath() } },
        (err, out) => (err ? reject(err) : resolve(out)),
      );
    });
    expect(stdout.trim()).toBe("found-me");
  });

  posixIt("keeps the last login-shell PATH available during a rescan", async () => {
    const shell = join(homedir(), "fake-login-shell");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    writeFileSync(shell, `#!/bin/sh\nprintf '__OMB_PATH__%s__OMB_END__' '${rcOnlyBin}'\n`);
    chmodSync(shell, 0o755);

    const previousShell = process.env.SHELL;
    const previousVitest = process.env.VITEST;
    try {
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin));

      resetPathCache();
      expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin);

      mkdirSync(rcOnlyBin, { recursive: true });
      writeFileSync(join(rcOnlyBin, "omb-rc-cli"), "");
      expect(findCliCandidates("omb-rc-cli")).toEqual([join(rcOnlyBin, "omb-rc-cli")]);
      expect(findCliInNewTerminal("omb-rc-cli")).toBe(process.platform === "linux" ? undefined : join(rcOnlyBin, "omb-rc-cli"));
    } finally {
      if (previousShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = previousShell;
      if (previousVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = previousVitest;
      resetPathCacheForTests();
    }
  });

  posixIt("runs the login-shell probe in its own session, so an interactive shell cannot take over the terminal", async () => {
    const shell = join(homedir(), "fake-login-shell");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    // Answers only when it leads its own process group, as a detached (setsid) child does; an attached one shares the server's.
    writeFileSync(shell, `#!/bin/sh\n[ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ] && printf '__OMB_PATH__%s__OMB_END__' '${rcOnlyBin}'\n`);
    chmodSync(shell, 0o755);

    const saved = { SHELL: process.env.SHELL, VITEST: process.env.VITEST };
    try {
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin));
    } finally {
      if (saved.SHELL === undefined) delete process.env.SHELL;
      else process.env.SHELL = saved.SHELL;
      if (saved.VITEST === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved.VITEST;
      resetPathCacheForTests();
    }
  });

  posixIt("uses the login-shell PATH once the shell exits, even when its rc leaves a job holding stdout open", async () => {
    const shell = join(homedir(), "fake-login-shell");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    const jobPid = join(homedir(), "rc-job.pid");
    writeFileSync(shell, `#!/bin/sh\nprintf '__OMB_PATH__%s__OMB_END__' '${rcOnlyBin}'\nsleep 30 &\necho $! > '${jobPid}'\n`);
    chmodSync(shell, 0o755);

    const saved = { SHELL: process.env.SHELL, VITEST: process.env.VITEST };
    try {
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin), { timeout: 3000 });
    } finally {
      if (existsSync(jobPid)) {
        try {
          process.kill(Number(readFileSync(jobPid, "utf8").trim()));
        } catch {}
      }
      if (saved.SHELL === undefined) delete process.env.SHELL;
      else process.env.SHELL = saved.SHELL;
      if (saved.VITEST === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved.VITEST;
      resetPathCacheForTests();
    }
  });

  posixIt("drops a login-shell probe whose output passes 1 MiB", async () => {
    const shell = join(homedir(), "fake-login-shell");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    const shellPid = join(homedir(), "flood-shell.pid");
    const finished = join(homedir(), "flood-finished");
    writeFileSync(
      shell,
      `#!/bin/sh\necho $$ > '${shellPid}'\nprintf '__OMB_PATH__%s__OMB_END__\\n' '${rcOnlyBin}'\nhead -c 2000000 /dev/zero\n: > '${finished}'\n`,
    );
    chmodSync(shell, 0o755);
    // /proc/<pid>/stat: a killed process its parent has not reaped yet (state Z) still answers kill(pid, 0).
    const procState = (pid: number) => {
      try {
        return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] ?? "?";
      } catch {
        return "?";
      }
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      return procState(pid) !== "Z";
    };

    const saved = { SHELL: process.env.SHELL, VITEST: process.env.VITEST };
    try {
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      const pid = await vi.waitFor(
        () => {
          const written = existsSync(shellPid) ? Number(readFileSync(shellPid, "utf8").trim()) : 0;
          expect(written).toBeGreaterThan(0);
          return written;
        },
        { timeout: 5000 },
      );
      await vi.waitFor(() => expect(alive(pid), `probe shell state ${procState(pid)}`).toBe(false), { timeout: 5000 });
      expect(existsSync(finished)).toBe(false);
      expect(augmentedPath().split(delimiter)).not.toContain(rcOnlyBin);
    } finally {
      if (saved.SHELL === undefined) delete process.env.SHELL;
      else process.env.SHELL = saved.SHELL;
      if (saved.VITEST === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved.VITEST;
      resetPathCacheForTests();
    }
  });

  posixIt("waits for the login shell's whole answer, even when the rest arrives after the shell exits", async () => {
    const shell = join(homedir(), "fake-login-shell");
    const firstBin = join(homedir(), "first", "bin");
    const restBin = join(homedir(), "rest", "bin");
    const shellPid = join(homedir(), "split-shell.pid");
    const go = join(homedir(), "split-answer.go");
    // The shell exits after half its answer; a job holding its stdout writes the rest once the test says go (bounded at 10 s).
    writeFileSync(
      shell,
      [
        "#!/bin/sh",
        `echo $$ > '${shellPid}'`,
        `printf '__OMB_PATH__%s' '${firstBin}'`,
        `(i=0; while [ ! -e '${go}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; printf ':%s__OMB_END__' '${restBin}') &`,
        "",
      ].join("\n"),
    );
    chmodSync(shell, 0o755);

    const saved = { SHELL: process.env.SHELL, VITEST: process.env.VITEST };
    try {
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      const pid = await vi.waitFor(() => {
        const written = existsSync(shellPid) ? Number(readFileSync(shellPid, "utf8").trim()) : 0;
        expect(written).toBeGreaterThan(0);
        return written;
      });
      // Gone from the process table = reaped, and Node emits "exit" as it reaps.
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      writeFileSync(go, "");
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(restBin), { timeout: 5000 });
      expect(augmentedPath().split(delimiter)).toContain(firstBin);
    } finally {
      if (saved.SHELL === undefined) delete process.env.SHELL;
      else process.env.SHELL = saved.SHELL;
      if (saved.VITEST === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved.VITEST;
      resetPathCacheForTests();
    }
  });

  posixIt("stops reading once the login shell's answer is complete, ignoring a background job's later output", async () => {
    const shell = join(homedir(), "fake-login-shell");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    const jobDir = mkdtempSync(join(homedir(), "late-job-"));
    const jobStatus = join(jobDir, "status");
    const jobGo = join(jobDir, "go");
    writeFileSync(
      shell,
      `#!/bin/sh\nprintf '__OMB_PATH__%s__OMB_END__' '${rcOnlyBin}'\n(i=0; while [ ! -e '${jobGo}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; head -c 800000 /dev/zero; echo $? > '${jobStatus}') &\n`,
    );
    chmodSync(shell, 0o755);

    const saved = { SHELL: process.env.SHELL, VITEST: process.env.VITEST };
    try {
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin));
      writeFileSync(jobGo, "");
      // A write nobody reads any more ends the job by SIGPIPE (141) on macOS and can fail with an error (1) on Linux;
      // 0 would mean it was all read.
      await vi.waitFor(() => expect(existsSync(jobStatus) && readFileSync(jobStatus, "utf8").trim()).toMatch(/^[1-9]\d*$/), {
        timeout: 5000,
      });
      expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin);
    } finally {
      writeFileSync(jobGo, "");
      if (saved.SHELL === undefined) delete process.env.SHELL;
      else process.env.SHELL = saved.SHELL;
      if (saved.VITEST === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved.VITEST;
      resetPathCacheForTests();
    }
  });

  posixIt("keeps the login-shell PATH in the same order after a rescan", async () => {
    const knownBin = join(homedir(), ".local", "bin");
    mkdirSync(knownBin, { recursive: true });
    const shell = join(homedir(), "fake-login-shell");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    writeFileSync(shell, `#!/bin/sh\nprintf '__OMB_PATH__%s__OMB_END__' '${rcOnlyBin}'\n`);
    chmodSync(shell, 0o755);

    const saved = { PATH: process.env.PATH, SHELL: process.env.SHELL, VITEST: process.env.VITEST };
    const restore = (key: keyof typeof saved) => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    };
    try {
      process.env.PATH = join(homedir(), "bare-path");
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin));
      const afterProbe = augmentedPath();

      resetPathCache();
      expect(augmentedPath()).toBe(afterProbe);
    } finally {
      restore("PATH");
      restore("SHELL");
      restore("VITEST");
      resetPathCacheForTests();
    }
  });

  posixIt("keeps a sealed fixture off machine-wide install dirs and the login shell (#2035)", async () => {
    // Real directories on this machine: Homebrew's codex lives in one of them.
    const machineDirs = ["/opt/homebrew/bin", "/usr/local/bin"].filter((dir) => existsSync(dir));
    const ownBin = join(homedir(), ".local", "bin");
    mkdirSync(ownBin, { recursive: true });
    const shell = join(homedir(), "fake-login-shell");
    const ran = join(homedir(), "login-shell-ran");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    writeFileSync(shell, `#!/bin/sh\n: > '${ran}'\nprintf '__OMB_PATH__%s__OMB_END__' '${rcOnlyBin}'\n`);
    chmodSync(shell, 0o755);

    const saved = { PATH: process.env.PATH, SHELL: process.env.SHELL, VITEST: process.env.VITEST };
    const restore = (key: keyof typeof saved) => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    };
    try {
      // A bare PATH, as the fixture has, so only discovery could add a dir.
      process.env.PATH = join(homedir(), "bare-path");
      process.env.SHELL = shell;
      delete process.env.VITEST;

      // Control: unsealed, the product scans both dirs; that is the leak.
      delete process.env.OMB_TEST_SEALED_PATH;
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toEqual(expect.arrayContaining(machineDirs));
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin));
      rmSync(ran);

      process.env.OMB_TEST_SEALED_PATH = "1";
      resetPathCacheForTests();
      const sealed = augmentedPath().split(delimiter);
      for (const dir of machineDirs) expect(sealed).not.toContain(dir);
      expect(sealed).toContain(ownBin);
      // The unsealed probe above landed well inside this; the sealed one never starts.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(existsSync(ran)).toBe(false);
      expect(augmentedPath().split(delimiter)).not.toContain(rcOnlyBin);
    } finally {
      delete process.env.OMB_TEST_SEALED_PATH;
      restore("PATH");
      restore("SHELL");
      restore("VITEST");
      resetPathCacheForTests();
    }
  });

  it("skips known dirs that do not exist", () => {
    resetPathCacheForTests();
    const parts = augmentedPath().split(delimiter);
    // temp home: .volta was never created, so it must not appear
    expect(parts).not.toContain(join(homedir(), ".volta", "bin"));
  });

  it.skipIf(process.platform !== "win32")("finds Antigravity installed after launch", () => {
    const previous = process.env.LOCALAPPDATA;
    const localAppData = mkdtempSync(join(tmpdir(), "omb-localappdata-"));
    try {
      process.env.LOCALAPPDATA = localAppData;
      const agyBin = join(localAppData, "agy", "bin");
      mkdirSync(agyBin, { recursive: true });
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(agyBin);
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
      resetPathCacheForTests();
      rmSync(localAppData, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("finds Devin CLI installed after launch without a refreshed user PATH", () => {
    const previous = { LOCALAPPDATA: process.env.LOCALAPPDATA, PATHEXT: process.env.PATHEXT };
    const localAppData = mkdtempSync(join(tmpdir(), "omb-localappdata-"));
    try {
      process.env.LOCALAPPDATA = localAppData;
      const devinBin = join(localAppData, "devin", "cli", "bin");
      mkdirSync(devinBin, { recursive: true });
      writeFileSync(join(devinBin, "devin.exe"), "");
      process.env.PATHEXT = ".exe";
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(devinBin);
      expect(findCliCandidates("devin")).toContain(join(devinBin, "devin.exe"));
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      resetPathCacheForTests();
      rmSync(localAppData, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("finds Docker Desktop's bin dir (#2117)", () => {
    const previous = process.env.ProgramFiles;
    const programFiles = mkdtempSync(join(tmpdir(), "omb-programfiles-"));
    try {
      process.env.ProgramFiles = programFiles;
      const dockerBin = join(programFiles, "Docker", "Docker", "resources", "bin");
      mkdirSync(dockerBin, { recursive: true });
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(dockerBin);
    } finally {
      if (previous === undefined) delete process.env.ProgramFiles;
      else process.env.ProgramFiles = previous;
      resetPathCacheForTests();
      rmSync(programFiles, { recursive: true, force: true });
    }
  });

  it("finds a Kimi install after launch with an unchanged Windows process PATH", () => {
    const platform = process.platform;
    const previousExt = process.env.PATHEXT;
    const bin = join(homedir(), ".kimi-code", "bin");
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.PATHEXT = ".cmd;.exe";
      resetPathCacheForTests();
      expect(findCliCandidates("kimi-fixture")).toEqual([]);
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "kimi-fixture.cmd"), "@echo off\n");
      resetPathCache();
      expect(findCliCandidates("kimi-fixture")).toContain(join(bin, "kimi-fixture.cmd"));
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      if (previousExt === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = previousExt;
      resetPathCacheForTests();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("finds Codex installed after launch on Windows by OpenAI's installer", () => {
    const realPlatform = process.platform;
    const previous = { LOCALAPPDATA: process.env.LOCALAPPDATA, PATHEXT: process.env.PATHEXT };
    const localAppData = mkdtempSync(join(tmpdir(), "omb-localappdata-"));
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.LOCALAPPDATA = localAppData;
      process.env.PATHEXT = ".com;.exe;.bat;.cmd";
      const codexBin = join(localAppData, "Programs", "OpenAI", "Codex", "bin");
      mkdirSync(codexBin, { recursive: true });
      writeFileSync(join(codexBin, "codex.exe"), "");
      resetPathCacheForTests();
      expect(findCliCandidates("codex").map((path) => path.toLowerCase())).toContain(join(codexBin, "codex.exe").toLowerCase());
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      resetPathCacheForTests();
      rmSync(localAppData, { recursive: true, force: true });
    }
  });

  it("finds Podman installed after launch on Windows", () => {
    const realPlatform = process.platform;
    const previous = { ProgramFiles: process.env.ProgramFiles, PATHEXT: process.env.PATHEXT };
    const programFiles = mkdtempSync(join(tmpdir(), "omb-programfiles-"));
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.ProgramFiles = programFiles;
      process.env.PATHEXT = ".com;.exe;.bat;.cmd";
      const podmanDir = join(programFiles, "RedHat", "Podman");
      mkdirSync(podmanDir, { recursive: true });
      writeFileSync(join(podmanDir, "podman.exe"), "");
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(podmanDir);
      expect(findCliCandidates("podman").map((path) => path.toLowerCase())).toContain(join(podmanDir, "podman.exe").toLowerCase());
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      resetPathCacheForTests();
      rmSync(programFiles, { recursive: true, force: true });
    }
  });
});

describe("userHome / harnessHome", () => {
  const realPlatform = process.platform;
  const setPlatform = (value: NodeJS.Platform) => {
    Object.defineProperty(process, "platform", { value, configurable: true });
  };

  afterEach(() => {
    setPlatform(realPlatform);
  });

  it("prefers HOME off Windows and USERPROFILE on Windows", () => {
    setPlatform("linux");
    expect(userHome({ HOME: "/home/alice", USERPROFILE: "C:\\Users\\alice" })).toBe("/home/alice");
    setPlatform("win32");
    expect(userHome({ HOME: "/home/alice", USERPROFILE: "C:\\Users\\alice" })).toBe("C:\\Users\\alice");
  });

  it("falls back through the other variable to homedir", () => {
    setPlatform("linux");
    expect(userHome({ USERPROFILE: "/home/alice" })).toBe("/home/alice");
    setPlatform("win32");
    expect(userHome({ HOME: "C:\\Users\\alice" })).toBe("C:\\Users\\alice");
    expect(userHome({})).toBe(homedir());
  });

  it("puts each harness's state directory under the user home", () => {
    expect(harnessHome("qwen", { HOME: "/home/alice" })).toBe(join("/home/alice", ".qwen"));
    expect(harnessHome("codex", { HOME: "/home/alice" })).toBe(join("/home/alice", ".codex"));
  });
});

// spawn(cli) alone finds nothing on Windows (no PATHEXT in libuv, no #!, and a .cmd throws since Node's CVE-2024-27980 fix).
// Fixtures are the two real npm shim shapes.
const winOnly = describe.skipIf(process.platform !== "win32");

// the exact bytes npm writes for a CLI whose bin is a native binary
const EXE_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\pkg\\bin\\ombfake.exe"   %*
`;

// ...and for one whose bin is a node script (the "_prog" dance)
const JS_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\bin\\ombfake.js" %*
`;

// ...and for one whose bin is an extensionless `#!/usr/bin/env node` script — cmd-shim keeps the
// package.json bin name verbatim (droid, grok)
const EXTENSIONLESS_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\bin\\ombfake" %*
`;

// ...and npm's own npm.cmd / npx.cmd, which Node's installer puts beside
// node.exe with CRLF endings: the CLI entry sits in a variable, next to a
// helper script
const npmLauncher = (name: "npm" | "npx") => {
  const upper = name.toUpperCase();
  return `:: Created by npm, please don't edit manually.
@ECHO OFF

SETLOCAL

SET "NODE_EXE=%~dp0\\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)

SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"
SET "${upper}_CLI_JS=%~dp0\\node_modules\\npm\\bin\\${name}-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_${upper}_CLI_JS=%%F\\node_modules\\npm\\bin\\${name}-cli.js"
)
IF EXIST "%NPM_PREFIX_${upper}_CLI_JS%" (
  SET "${upper}_CLI_JS=%NPM_PREFIX_${upper}_CLI_JS%"
)

"%NODE_EXE%" "%${upper}_CLI_JS%" %*
`.replaceAll("\n", "\r\n");
};

describe("resolveCli", () => {
  it.skipIf(process.platform === "win32")("is identity off Windows — the kernel already resolves PATH and #!", () => {
    expect(resolveCli("claude", ["-p", "hi"])).toEqual({ command: "claude", args: ["-p", "hi"] });
  });
});

winOnly("resolveCli (Windows)", () => {
  let dir: string;
  const onPath = () => {
    process.env.OMB_EXTRA_PATH = dir;
    resetPathCacheForTests();
  };
  const shimWith = (name: string, body: string, target: string, targetBody: string) => {
    writeFileSync(join(dir, name), body);
    mkdirSync(join(dir, "node_modules", "pkg", "bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "bin", target), targetBody);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-shim-"));
  });
  afterEach(async () => {
    delete process.env.OMB_EXTRA_PATH;
    resetPathCacheForTests();
    // These tests spawn the shims out of this directory; a just-exited one can
    // still be holding it for a beat after the call returns.
    await removeTempDir(dir);
  });

  it("parses an npm .cmd shim down to the .exe it wraps", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    onPath();
    expect(resolveCli("ombfake", ["-p", "hi"])).toEqual({
      command: join(dir, "node_modules", "pkg", "bin", "ombfake.exe"),
      args: ["-p", "hi"],
    });
  });

  it("uses the supplied PATH and PATHEXT without depending on the app environment", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    expect(resolveCli("ombfake", ["acp"], { Path: dir, PATHEXT: ".CMD" })).toEqual({
      command: join(dir, "node_modules", "pkg", "bin", "ombfake.exe"),
      args: ["acp"],
    });
    onPath();
    expect(resolveCli("ombfake", [], { PATH: "", PATHEXT: ".CMD" })).toEqual({ command: "ombfake", args: [] });
  });

  it.each(["archive file", "virtual directory"])("resolves the DeepSeek desktop CLI with an ASAR %s", (archiveType) => {
    const exe = join(dir, "DeepSeek Harness.exe");
    const archive = join(dir, "resources", "app.asar");
    const shim = join(dir, "dsh.cmd");
    writeFileSync(exe, "MZ");
    mkdirSync(join(dir, "resources"));
    if (archiveType === "virtual directory") {
      mkdirSync(join(archive, "dsh"), { recursive: true });
      writeFileSync(join(archive, "dsh", "cli.js"), "");
    } else {
      writeFileSync(archive, "");
    }
    writeFileSync(shim, [
      "@echo off",
      'set "ELECTRON_RUN_AS_NODE=1"',
      '"%~dp0DeepSeek Harness.exe" --expose-internals "%~dp0resources\\app.asar\\dsh\\cli.js" %*',
      "exit /b %errorlevel%",
    ].join("\r\n"));
    expect(resolveCli(shim, ["--profile", "acp"])).toEqual({
      command: exe,
      args: ["--expose-internals", join(archive, "dsh", "cli.js"), "--profile", "acp"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
  });

  it("parses an npm .cmd shim down to `node <cli.js>`, never the shim's own node.exe", async () => {
    shimWith("ombfake.cmd", JS_SHIM, "ombfake.js", "console.log('js target ' + process.argv.slice(2).join(','));\n");
    onPath();
    const r = resolveCli("ombfake", ["-p", "hi"]);
    expect(r.args).toEqual([join(dir, "node_modules", "pkg", "bin", "ombfake.js"), "-p", "hi"]);
    expect(r.command.toLowerCase()).toMatch(/node\.exe$/);
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("js target -p,hi");
  });

  it("parses an npm .cmd shim down to the extensionless node script it wraps (#3594)", async () => {
    shimWith("ombfake.cmd", EXTENSIONLESS_SHIM, "ombfake", "#!/usr/bin/env node\nconsole.log('shim target ' + process.argv.slice(2).join(','));\n");
    onPath();
    const r = resolveCli("ombfake", ["-p", "hi"]);
    expect(r.command.toLowerCase()).toMatch(/node(\.exe)?$/);
    expect(r.args).toEqual([join(dir, "node_modules", "pkg", "bin", "ombfake"), "-p", "hi"]);
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("shim target -p,hi");
  });

  it.each(["npm", "npx"] as const)("parses npm's own %s.cmd down to `node <cli.js>`, not its prefix helper", async (name) => {
    writeFileSync(join(dir, `${name}.cmd`), npmLauncher(name));
    const bin = join(dir, "node_modules", "npm", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "npm-prefix.js"), "console.log('prefix helper');\n");
    writeFileSync(join(bin, `${name}-cli.js`), `console.log('${name} entry ' + process.argv.slice(2).join(','));\n`);
    onPath();
    const r = resolveCli(name, ["-y", "mcp-remote"]);
    expect(r.args).toEqual([join(bin, `${name}-cli.js`), "-y", "mcp-remote"]);
    expect(r.command.toLowerCase()).toMatch(/node\.exe$/);
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe(`${name} entry -y,mcp-remote`);
  });

  it("prefers the PATHEXT hit over the extensionless sibling npm installs beside it", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    writeFileSync(join(dir, "ombfake"), "#!/bin/sh\n# the POSIX shim — unrunnable here\n");
    onPath();
    expect(resolveCli("ombfake", []).command).toBe(join(dir, "node_modules", "pkg", "bin", "ombfake.exe"));
  });

  it("runs a #!node script through node — Windows has no shebang support", async () => {
    const script = join(dir, "ombfake-cli.ts");
    writeFileSync(script, "#!/usr/bin/env node\nconsole.log('shebang ' + process.argv.slice(2).join(','));\n");
    const r = resolveCli(script, ["a", "b"]);
    expect(r.command.toLowerCase()).toMatch(/node(\.exe)?$/);
    expect(r.args).toEqual([script, "a", "b"]);

    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("shebang a,b");
  });

  it("resolves a Cursor PowerShell -File shim to powershell.exe and the sibling script", async () => {
    const ps1 = join(dir, "cursor-agent.ps1");
    mkdirSync(join(dir, "versions"), { recursive: true });
    writeFileSync(join(dir, "versions", "promote-staged.cmd"), "@echo off\r\n");
    writeFileSync(ps1, 'Write-Output ("cursor " + ($args -join ","))\r\n');
    writeFileSync(join(dir, "cursor-agent.cmd"), [
      "@echo off",
      'if exist "%~dp0versions\\promote-staged.cmd" call "%~dp0versions\\promote-staged.cmd"',
      'set "SCRIPT_DIR=%~dp0"',
      '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*',
    ].join("\r\n"));
    onPath();
    const root = process.env.SystemRoot || process.env.WINDIR || "";
    const resolved = resolveCli("cursor-agent", ["--version"]);
    expect(resolved.command.toLowerCase()).toBe(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe").toLowerCase());
    expect(resolved.args).toEqual(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "--version"]);
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(resolved.command, resolved.args, (err, out) => (err ? reject(err) : resolve(out)));
    });
    expect(stdout.trim()).toBe("cursor --version");
  });

  it("resolves a bare powershell.exe -File sibling from PATH", () => {
    const ps1 = join(dir, "tool.ps1");
    writeFileSync(ps1, 'Write-Output ("tool " + ($args -join ","))\r\n');
    writeFileSync(join(dir, "tool.cmd"), 'powershell.exe -NoProfile -File "%SCRIPT_DIR%\\tool.ps1" %*\r\n');
    onPath();
    const resolved = resolveCli("tool", ["--version"]);
    expect(resolved.command.toLowerCase()).toMatch(/powershell\.exe$/);
    expect(resolved.args).toEqual(["-NoProfile", "-File", ps1, "--version"]);
  });

  it("leaves a non-sibling or -Command PowerShell launcher as the .cmd", () => {
    const outside = join(dir, "..", "omb-outside.ps1");
    const escaped = join(dir, "escaped.cmd");
    const commanded = join(dir, "commanded.cmd");
    writeFileSync(outside, "Write-Output no\r\n");
    writeFileSync(escaped, '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -File "%SCRIPT_DIR%\\..\\omb-outside.ps1" %*\r\n');
    writeFileSync(commanded, 'powershell.exe -Command "Write-Output hi"\r\n');
    writeFileSync(join(dir, "ok.ps1"), "Write-Output ok\r\n");
    const mixedCommand = join(dir, "mixed-command.cmd");
    const mixedSlash = join(dir, "mixed-c.cmd");
    writeFileSync(mixedCommand, 'powershell.exe -Command "Write-Output hi" -File "%SCRIPT_DIR%\\ok.ps1"\r\n');
    writeFileSync(mixedSlash, 'powershell.exe /c "Write-Output hi" -File "%SCRIPT_DIR%\\ok.ps1"\r\n');
    onPath();
    try {
      expect(resolveCli("escaped", ["--version"]).command.toLowerCase()).toBe(escaped.toLowerCase());
      expect(resolveCli("commanded", []).command.toLowerCase()).toBe(commanded.toLowerCase());
      expect(resolveCli("mixed-command", []).command.toLowerCase()).toBe(mixedCommand.toLowerCase());
      expect(resolveCli("mixed-c", []).command.toLowerCase()).toBe(mixedSlash.toLowerCase());
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it("never crosses the no-shell boundary for an unparseable shim", () => {
    const shim = join(dir, "ombfake.cmd");
    writeFileSync(shim, "@ECHO OFF\ncustom-launcher %*\n");
    onPath();
    const payload = JSON.stringify({
      mcpServers: {
        ogb: {
          command: "C:\\Program Files\\nodejs\\node.exe",
          args: ["a b", "%PATH%", "x&y|z", "q^r", "<in>out"],
          env: { TOK: 'he said "hi"' },
        },
      },
    });
    const resolved = resolveCli("ombfake", ["--mcp-config", payload]);
    expect(resolved.command.toLowerCase()).toBe(shim.toLowerCase());
    expect(resolved.args).toEqual(["--mcp-config", payload]);
  });

  it("resolves portable Hermes to embedded Python without interpreting arguments", () => {
    const root = join(dir, "portable Hermes & tools");
    mkdirSync(join(root, "hermes_cli"), { recursive: true });
    writeFileSync(join(root, "hermes_cli", "main.py"), "");
    const shim = join(root, "hermes.bat");
    writeFileSync(shim, '"%PYTHON_EXE%" -m hermes_cli.main %*\r\n');
    const args = ["acp", 'a b & c | %PATH% "quoted"', "你好"];
    const resolved = resolveCli(shim, args);
    expect(resolved.command).toBe(join(root, "python_embedded", "python.exe"));
    expect(resolved.args[0]).toBe("-c");
    expect(resolved.args.slice(2)).toEqual([root, ...args]);
    expect(resolveCli(`"${shim}"`, args)).toEqual(resolved);
    expect(resolveCli(relative(process.cwd(), shim), args)).toEqual(resolved);
  });

  it("does not treat unrelated batch files or incomplete layouts as portable Hermes", () => {
    const shim = join(dir, "hermes.bat");
    writeFileSync(shim, '"%PYTHON_EXE%" -m hermes_cli.main %*\r\n');
    expect(resolveCli(shim, ["acp"])).toEqual({ command: shim, args: ["acp"] });
    mkdirSync(join(dir, "hermes_cli"));
    writeFileSync(join(dir, "hermes_cli", "main.py"), "");
    writeFileSync(shim, "custom-launcher %*\r\n");
    expect(resolveCli(shim, ["acp"])).toEqual({ command: shim, args: ["acp"] });
  });

  it("hands an unknown CLI back untouched so spawn reports its own ENOENT", () => {
    onPath();
    expect(resolveCli("definitely-not-installed", ["-p"])).toEqual({
      command: "definitely-not-installed",
      args: ["-p"],
    });
  });
});

describe("splitCliString", () => {
  it("splits wrapper command + fixed args, honoring quotes", () => {
    expect(splitCliString("/usr/local/bin/ag claude agp")).toEqual(["/usr/local/bin/ag", "claude", "agp"]);
    expect(splitCliString('"/opt/my tools/cli" --flag with space')).toEqual(["/opt/my tools/cli", "--flag", "with", "space"]);
    expect(splitCliString("claude")).toEqual(["claude"]);
    expect(splitCliString("  ")).toEqual([]);
  });

  it("strips quotes from a lone quoted path — the spaced-path case", () => {
    // a user quoting a path with spaces pastes ONE token; the quotes must
    // not survive into the spawn, or every turn dies ENOENT on a filename
    // that literally contains quote characters
    expect(splitCliString('"/opt/my tools/claude"')).toEqual(["/opt/my tools/claude"]);
  });
});

describe("resolveCli with wrapper commands", () => {
  posixIt("puts wrapper subcommands BEFORE invocation args", () => {
    const resolved = resolveCli("/usr/local/bin/ag claude agp", ["--help"]);
    expect(resolved.command).toBe("/usr/local/bin/ag");
    expect(resolved.args).toEqual(["claude", "agp", "--help"]);
  });

  posixIt("strips quotes from a single-token quoted path", () => {
    expect(resolveCli('"/opt/my tools/claude"', ["--help"])).toEqual({
      command: "/opt/my tools/claude",
      args: ["--help"],
    });
  });

  posixIt("keeps an EXISTING unquoted spaced path whole — what the candidates list emits", () => {
    const bin = join(homedir(), ".local", "bin");
    mkdirSync(bin, { recursive: true });
    // simulate "/Applications/My Tools/claude": a real file at a spaced path
    const spacedDir = join(bin, "omb space dir");
    mkdirSync(spacedDir, { recursive: true });
    const spaced = join(spacedDir, "myclaude");
    writeFileSync(spaced, "#!/bin/sh\n");
    expect(resolveCli(spaced, ["--version"])).toEqual({
      command: spaced,
      args: ["--version"],
    });
    // a NONEXISTENT spaced string still splits (wrapper interpretation)
    expect(resolveCli(join(spacedDir, "nope two words"), ["--version"])).toEqual({
      command: join(bin, "omb"),
      args: ["space", "dir/nope", "two", "words", "--version"],
    });
  });
});

describe("registerPathDir", () => {
  afterEach(() => resetPathCacheForTests());

  it("puts an app-managed directory ahead of PATH once it exists, and survives a rescan", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-registered-path-"));
    const missing = join(dir, "not-yet");
    try {
      registerPathDir(missing);
      expect(augmentedPath().split(delimiter)).not.toContain(missing);
      mkdirSync(missing);
      resetPathCache();
      expect(augmentedPath().split(delimiter)[0]).toBe(missing);
      registerPathDir(missing);
      expect(augmentedPath().split(delimiter).filter((d) => d === missing)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("registerFallbackPathDir", () => {
  let originalPath: string | undefined;
  afterEach(() => {
    process.env.PATH = originalPath;
    resetPathCacheForTests();
  });

  posixIt("keeps an app-installed directory last even when the inherited PATH already lists it first", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-fallback-path-"));
    originalPath = process.env.PATH;
    try {
      const own = join(dir, "own-bin");
      const fallback = join(dir, "app-bin");
      mkdirSync(own);
      mkdirSync(fallback);
      process.env.PATH = [fallback, own].join(delimiter);
      resetPathCacheForTests();
      registerFallbackPathDir(fallback);
      const path = augmentedPath().split(delimiter);
      expect(path.at(-1)).toBe(fallback);
      expect(path.filter((entry) => entry === fallback)).toHaveLength(1);
      expect(path.indexOf(own)).toBeLessThan(path.indexOf(fallback));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  posixIt("puts an app-installed directory after PATH and the vendors' own folders, so a person's copy wins", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-fallback-path-"));
    originalPath = process.env.PATH;
    try {
      const own = join(dir, "own-bin");
      const fallback = join(dir, "app-bin");
      mkdirSync(own);
      mkdirSync(fallback);
      for (const folder of [own, fallback]) writeFileSync(join(folder, "fake-tool"), "#!/bin/sh\n", { mode: 0o755 });
      process.env.PATH = own;
      resetPathCacheForTests();
      registerFallbackPathDir(fallback);
      const path = augmentedPath().split(delimiter);
      expect(path.at(-1)).toBe(fallback);
      expect(path.indexOf(own)).toBeLessThan(path.indexOf(fallback));
      expect(findCliCandidates("fake-tool")).toEqual([join(own, "fake-tool"), join(fallback, "fake-tool")]);
      // A vendor default folder (~/.opencode/bin) also comes first.
      const vendor = join(homedir(), ".opencode", "bin");
      mkdirSync(vendor, { recursive: true });
      resetPathCache();
      const rescanned = augmentedPath().split(delimiter);
      expect(rescanned.indexOf(vendor)).toBeLessThan(rescanned.indexOf(fallback));
      rmSync(join(homedir(), ".opencode"), { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
