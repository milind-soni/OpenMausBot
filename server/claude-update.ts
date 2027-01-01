import type { ExecFileOptions } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { enginesBinDir, installNpmEngine, npmModulesIn } from "./engine-install.ts";
import { augmentedPath, findCliCandidates } from "./env-path.ts";
import { imagePrefix } from "./image-engines.ts";
import { describeSpawnFailure, execCli } from "./procs.ts";

type ExecCli = (
  cli: string,
  args: string[],
  options: ExecFileOptions,
  callback: (error: Error | null, stdout: string, stderr?: string) => void,
) => void;

const FALLBACK = "Run `claude update` in Terminal, then refresh Engines.";

/** Claude Code's npm package: the one ClaudeDriver's install descriptor names. */
export const CLAUDE_CODE_PACKAGE = "@anthropic-ai/claude-code";

/** The copy Settings installed into the app's npm prefix shadows every other on PATH, and `claude update` cannot update it:
 * Claude's updater reinstalls through the first npm it finds. A configured path or wrapper is never the app's copy. */
export function isAppInstalledClaude(cli: string, binDir: string = enginesBinDir()): boolean {
  const resolved = findCliCandidates(cli)[0];
  return resolved !== undefined && dirname(resolved) === binDir;
}

/** The copy that came with this server's own Node (a Cloud home's or server image's, installed as root at build time), when
 * this user may not change it: `claude update` always fails there. A configured path keeps running whatever it names, so
 * it is never replaced by a copy in the app's folder. */
export function isReadOnlyImageClaude(cli: string, prefix: string = imagePrefix(), platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32" || /[/\\]/.test(cli)) return false;
  const resolved = findCliCandidates(cli)[0];
  if (resolved === undefined) return false;
  try {
    const modules = realpathSync(npmModulesIn(prefix, platform));
    if (!realpathSync(resolved).startsWith(`${join(modules, CLAUDE_CODE_PACKAGE)}/`)) return false;
    try {
      accessSync(dirname(join(modules, CLAUDE_CODE_PACKAGE)), constants.W_OK);
      return false;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}

export interface AppCopy {
  /** The app installs the newer copy into its own folder, which goes first on PATH, instead of running `claude update`. */
  owns: (cli: string) => boolean;
  reinstall: (cli: string, env: NodeJS.ProcessEnv, stopped?: () => boolean) => Promise<void>;
}

const appCopy: AppCopy = {
  owns: (cli) => isAppInstalledClaude(cli) || isReadOnlyImageClaude(cli),
  reinstall: (cli, env, stopped) => installNpmEngine(CLAUDE_CODE_PACKAGE, { cli, env, stopped }),
};

function stderrOf(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  return typeof stderr === "string"
    ? stderr
    : Buffer.isBuffer(stderr)
      ? stderr.toString("utf8")
      : "";
}

function run(
  execute: ExecCli,
  cli: string,
  args: string[],
  options: ExecFileOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execute(cli, args, options, (error, stdout, stderr) => {
      if (error) {
        if ((error as { stderr?: unknown }).stderr === undefined && stderr) {
          Object.assign(error, { stderr });
        }
        reject(error);
      }
      else resolve(stdout);
    });
  });
}

function updateFailure(error: unknown, cli: string): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  const processError = err as NodeJS.ErrnoException & { killed?: boolean };
  if (processError.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new Error(`Claude update produced too much output. ${FALLBACK}`);
  }
  if (typeof processError.code === "string") {
    return new Error(`${describeSpawnFailure(processError, cli).message}. ${FALLBACK}`);
  }
  if (processError.killed) {
    return new Error(`Claude update timed out after 3 minutes. ${FALLBACK}`);
  }
  const detail = (stderrOf(err).trim() || err.message).split("\n")[0].slice(0, 400);
  return new Error(`Claude update failed${detail ? `: ${detail}` : ""}. ${FALLBACK}`);
}

/** The caller owns the environment, so credentials are stripped before the executable (or a wrapper) launches. */
export async function updateClaudeCli(
  cli: string,
  env: NodeJS.ProcessEnv,
  execute: ExecCli = execCli,
  own: AppCopy = appCopy,
  disabled: () => boolean = () => false,
): Promise<{ version: string }> {
  if (disabled()) throw new Error("Claude is disabled, so it was not updated.");
  if (own.owns(cli)) {
    try {
      await own.reinstall(cli, env, disabled);
      // The first copy in the app's folder only now joins PATH; the caller's PATH still finds the one it replaces.
      env = { ...env, PATH: augmentedPath() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Claude update failed: ${message}`);
    }
  } else {
    try {
      await run(execute, cli, ["update"], {
        env,
        timeout: 180_000,
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      throw updateFailure(error, cli);
    }
  }

  if (disabled()) throw new Error("Claude was disabled during the update, so its new version was not checked.");
  try {
    const stdout = await run(execute, cli, ["--version"], {
      env,
      timeout: 10_000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    });
    const version = stdout.trim().split("\n")[0];
    if (!version) throw new Error("Claude returned an empty version");
    return { version };
  } catch {
    throw new Error("Claude finished updating, but OpenMausBot could not verify the installed version. Refresh Engines to check it.");
  }
}
