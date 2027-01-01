import type { ExecFileOptions } from "node:child_process";
import { describe, expect, it } from "vitest";

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { CLAUDE_CODE_PACKAGE, isAppInstalledClaude, isReadOnlyImageClaude, updateClaudeCli, type AppCopy } from "./claude-update.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { npmPackageOf } from "./engine-install.ts";
import { augmentedPath, registerPathDir, resetPathCache, resetPathCacheForTests } from "./env-path.ts";

type Callback = (error: Error | null, stdout: string, stderr?: string) => void;

const noAppCopy: AppCopy = { owns: () => false, reinstall: async () => { throw new Error("not the app's copy"); } };

describe("updateClaudeCli", () => {
  it("launches no command once Claude is disabled, before or during the update", async () => {
    let off = true;
    const calls: string[][] = [];
    const execute = (_cli: string, args: string[], _options: ExecFileOptions, callback: Callback) => {
      calls.push(args);
      off = true;
      callback(null, args[0] === "--version" ? "2.1.257 (Claude Code)\n" : "updated\n");
    };
    await expect(updateClaudeCli("/opt/claude", {}, execute, noAppCopy, () => off)).rejects.toThrow("Claude is disabled");
    expect(calls).toEqual([]);
    off = false;
    await expect(updateClaudeCli("/opt/claude", {}, execute, noAppCopy, () => off)).rejects.toThrow("disabled during the update");
    expect(calls).toEqual([["update"]]);

    off = false;
    let seen: boolean | undefined;
    const own: AppCopy = { owns: () => true, reinstall: async (_cli, _env, stopped) => { off = true; seen = stopped?.(); } };
    await expect(updateClaudeCli("claude", {}, execute, own, () => off)).rejects.toThrow("disabled during the update");
    expect(seen).toBe(true);
  });

  it("runs the official updater before verifying the installed version", async () => {
    const calls: Array<{ cli: string; args: string[]; options: ExecFileOptions }> = [];
    const execute = (cli: string, args: string[], options: ExecFileOptions, callback: Callback) => {
      calls.push({ cli, args, options });
      callback(null, args[0] === "--version" ? "2.1.257 (Claude Code)\n" : "updated\n");
    };

    await expect(updateClaudeCli("/opt/claude", { PATH: "/bin" }, execute, noAppCopy)).resolves.toEqual({
      version: "2.1.257 (Claude Code)",
    });
    expect(calls.map((call) => call.args)).toEqual([["update"], ["--version"]]);
    expect(calls[0].options).toMatchObject({ timeout: 180_000, killSignal: "SIGKILL" });
    expect(calls[0].options.env).toEqual({ PATH: "/bin" });
  });

  it("does not probe the version after a failed update and gives a manual fallback", async () => {
    let calls = 0;
    const execute = (_cli: string, _args: string[], _options: ExecFileOptions, callback: Callback) => {
      calls += 1;
      const error = Object.assign(new Error("exit 1"), { code: 1, stderr: "permission denied by updater\nmore" });
      callback(error, "", "permission denied by updater");
    };

    await expect(updateClaudeCli("claude", {}, execute, noAppCopy)).rejects.toThrow(
      "Claude update failed: permission denied by updater. Run `claude update` in Terminal",
    );
    expect(calls).toBe(1);
  });

  it("reports when the update finishes but version verification fails", async () => {
    const execute = (_cli: string, args: string[], _options: ExecFileOptions, callback: Callback) => {
      if (args[0] === "update") callback(null, "updated");
      else callback(Object.assign(new Error("spawn failed"), { code: "ENOENT" }), "");
    };

    await expect(updateClaudeCli("claude", {}, execute, noAppCopy)).rejects.toThrow(
      "Claude finished updating, but OpenMausBot could not verify",
    );
  });

  it("updates the copy the app installed through npm, not `claude update`, and reports that copy's version", async () => {
    const calls: string[][] = [];
    const reinstalled: Array<{ cli: string; env: NodeJS.ProcessEnv }> = [];
    const execute = (_cli: string, args: string[], _options: ExecFileOptions, callback: Callback) => {
      calls.push(args);
      callback(null, "2.1.295 (Claude Code)\n");
    };
    const own: AppCopy = { owns: () => true, reinstall: async (cli, env) => { reinstalled.push({ cli, env }); } };

    await expect(updateClaudeCli("claude", { PATH: "/engines" }, execute, own)).resolves.toEqual({ version: "2.1.295 (Claude Code)" });
    expect(reinstalled).toEqual([{ cli: "claude", env: { PATH: "/engines" } }]);
    expect(calls).toEqual([["--version"]]);
  });

  it("reports an npm failure on the app's copy without probing the version", async () => {
    let calls = 0;
    const execute = (_cli: string, _args: string[], _options: ExecFileOptions, callback: Callback) => {
      calls += 1;
      callback(null, "2.1.272 (Claude Code)\n");
    };
    const own: AppCopy = { owns: () => true, reinstall: async () => { throw new Error("npm could not install @anthropic-ai/claude-code on this server."); } };

    await expect(updateClaudeCli("claude", {}, execute, own)).rejects.toThrow(
      "Claude update failed: npm could not install @anthropic-ai/claude-code on this server.",
    );
    expect(calls).toBe(0);
  });
});

describe("isAppInstalledClaude", () => {
  it("is true only when the claude a turn runs is the one in the app's engines folder", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-claude-update-"));
    try {
      const engines = join(root, "tools", "npm", "bin");
      const other = join(root, "elsewhere");
      mkdirSync(engines, { recursive: true });
      mkdirSync(other, { recursive: true });
      // Windows discovery follows PATHEXT; an extensionless POSIX stub is not a runnable CLI there.
      const name = process.platform === "win32" ? "claude.cmd" : "claude";
      writeFileSync(join(engines, name), process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
      resetPathCacheForTests();
      registerPathDir(engines);

      expect(isAppInstalledClaude("claude", engines)).toBe(true);
      expect(isAppInstalledClaude("claude", other)).toBe(false);
      expect(isAppInstalledClaude("/opt/homebrew/bin/claude", engines)).toBe(false);
      expect(isAppInstalledClaude("/usr/local/bin/ag claude agp", engines)).toBe(false);
    } finally {
      resetPathCacheForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the same package ClaudeDriver installs", () => {
    expect(npmPackageOf(ClaudeDriver.install)).toBe(CLAUDE_CODE_PACKAGE);
  });
});

// Root may write anywhere, and Windows servers have no image copy.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("the Claude Code a server image carries", () => {
  const program = (version: string) => `#!/bin/sh\n[ "$1" = update ] && { echo "No permission to install the update" >&2; exit 1; }\necho "${version} (Claude Code)"\n`;

  /** `prefix` laid out as `npm install -g` leaves it, its bin on PATH and its packages read-only unless `writable`. */
  async function withImageCopy(test: (paths: { root: string; prefix: string; bin: string }) => Promise<void> | void, writable = false) {
    const root = mkdtempSync(join(tmpdir(), "omb-image-claude-"));
    const prefix = join(root, "usr-local");
    const modules = join(prefix, "lib", "node_modules");
    const folder = join(modules, ...CLAUDE_CODE_PACKAGE.split("/"));
    const bin = join(prefix, "bin");
    const path = process.env.OMB_EXTRA_PATH;
    try {
      mkdirSync(folder, { recursive: true });
      mkdirSync(bin);
      writeFileSync(join(folder, "claude.sh"), program("2.1.353"), { mode: 0o755 });
      symlinkSync(join("..", "lib", "node_modules", CLAUDE_CODE_PACKAGE, "claude.sh"), join(bin, "claude"));
      if (!writable) for (const dir of [folder, join(folder, ".."), modules]) chmodSync(dir, 0o555);
      resetPathCacheForTests();
      process.env.OMB_EXTRA_PATH = bin;
      await test({ root, prefix, bin });
    } finally {
      if (path === undefined) delete process.env.OMB_EXTRA_PATH;
      else process.env.OMB_EXTRA_PATH = path;
      resetPathCacheForTests();
      for (const dir of [modules, join(folder, ".."), folder]) chmodSync(dir, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("is told apart from a copy this user may update and from a configured path", async () => {
    await withImageCopy(({ root, prefix, bin }) => {
      expect(isReadOnlyImageClaude("claude", prefix)).toBe(true);
      expect(isReadOnlyImageClaude(join(bin, "claude"), prefix)).toBe(false);
      expect(isReadOnlyImageClaude("claude", join(root, "another"))).toBe(false);
      expect(isReadOnlyImageClaude("claude", prefix, "win32")).toBe(false);
    });
    await withImageCopy(({ prefix }) => expect(isReadOnlyImageClaude("claude", prefix)).toBe(false), true);
  });

  it("gets a newer copy in the app's folder, and the version reported is that copy's", async () => {
    await withImageCopy(async ({ root, prefix }) => {
      const engines = join(root, "data", "tools", "npm", "bin");
      const own: AppCopy = {
        owns: (cli) => isReadOnlyImageClaude(cli, prefix),
        reinstall: async () => {
          mkdirSync(engines, { recursive: true });
          writeFileSync(join(engines, "claude"), program("2.1.357"), { mode: 0o755 });
          registerPathDir(engines);
          resetPathCache();
        },
      };
      const env = { PATH: augmentedPath() };
      expect(env.PATH.split(delimiter)).not.toContain(engines);
      await expect(updateClaudeCli("claude", env, undefined, own)).resolves.toEqual({ version: "2.1.357 (Claude Code)" });
      expect(isReadOnlyImageClaude("claude", prefix)).toBe(false);
    });
  });
});
