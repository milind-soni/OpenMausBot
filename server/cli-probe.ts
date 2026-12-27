// Settings → engines "Test": run a CLI's `--version` (A0 Lite's `info`) with only PATH, never inherited credentials.
import { relative } from "node:path";

import { BOX_ENV_OWN_ENGINE_ONLY } from "./bot-box/env.ts";
import { botBox } from "./bot-box/box.ts";
import { DATA_DIR, PROVIDER_CREDENTIAL_ENV, stripCredentialEnv, stripWorkspaceCredentialEnv } from "./config.ts";
import { clientInstall } from "./contracts.ts";
import { cliOutsideBoxMounts, engineInstallRoots } from "./engine-roots.ts";
import { INSTALLED_COPY_ENV } from "./engine-versions.ts";
import type { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { notThisCli, notThisCliCode } from "./drivers/acp/version-probe.ts";
import { augmentedPath } from "./env-path.ts";
import { describeSpawnFailure, execCli } from "./procs.ts";
import type { EngineCliReason } from "../shared/engine-cli-reason.ts";

/** `messageCode`: the English `message` as a code the desktop app translates, when there is one. */
type CliTestResult = { ok: boolean; version?: string; message?: string; messageCode?: EngineCliReason; install?: (typeof BUILT_IN_DRIVERS)[number]["install"] };

const CLI_TEST_TIMEOUT_SECONDS = 10;
const CLI_TEST_MAX_OUTPUT_KIB = 64;

/** The tool folders a custom CLI inside the data folder must sit under for a boxed turn to see it, or null while turns
 * are not boxed — and for a path outside the data folder or under one of them already. */
export function cliBoxMountRoots(cli: string): string[] | null {
  if (!botBox.enabled() && !botBox.refusing()) return null;
  if (!cliOutsideBoxMounts(cli, DATA_DIR)) return null;
  return engineInstallRoots(DATA_DIR).map((root) => relative(DATA_DIR, root));
}

export async function testCliBinary(
  cli: string,
  driver: (typeof BUILT_IN_DRIVERS)[number] | undefined,
  mountRoots: (cli: string) => string[] | null = cliBoxMountRoots,
): Promise<CliTestResult> {
  const roots = mountRoots(cli);
  if (roots) {
    const shown = roots.join(", ");
    return { ok: false, message: `\`${cli}\` is in the data folder, which the bots' sandbox hides from turns. Put it under ${shown}, or set a path outside the data folder.`, messageCode: { code: "cli-outside-box-mounts", params: { cli, roots: shown } } };
  }
  if (driver?.driverKind === "antigravityAgent") {
    const antigravity = await import("./drivers/antigravity-runtime.ts");
    if (antigravity.isAntigravityNativeAlias(cli) || antigravity.isAntigravityPinnedAlias(cli) || antigravity.isAntigravityAgyPath(cli)) {
      try {
        const runtime = await antigravity.resolveAntigravityRuntime(cli, cliProbeEnvironment());
        return { ok: true, ...(runtime.version ? { version: runtime.version } : {}), message: runtime.source === "managed"
          ? "Runs the Google Antigravity CLI installed here." : `Runs the Antigravity CLI at ${runtime.executablePath}.` };
      } catch (error) {
        // Nothing installed yet is no reason to refuse the path: the card installs the CLI it names.
        if (error instanceof antigravity.AntigravitySetupError && error.missing) {
          return { ok: true, message: error.old ? error.message : "Nothing is installed yet: the card installs Google's Antigravity CLI here." };
        }
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  if (driver?.driverKind === "a0liteAgent") {
    // A0 Lite has no --version: the first line of `a0lite info` names its version, as its snapshot reads it.
    const { a0liteVersionFromInfo } = await import("./drivers/acp/a0lite.ts");
    return runVersion(cli, driver, ["info"], a0liteVersionFromInfo);
  }
  return runVersion(cli, driver);
}

/** `read`: the version in the CLI's answer, or null when the answer names none (another program), for a CLI whose check is
 * not `--version`. */
function runVersion(
  cli: string,
  driver: (typeof BUILT_IN_DRIVERS)[number] | undefined,
  args: readonly string[] = ["--version"],
  read?: (stdout: string) => string | null,
): Promise<CliTestResult> {
  return new Promise((resolve) => {
    execCli(
      cli,
      [...args],
      {
        timeout: CLI_TEST_TIMEOUT_SECONDS * 1_000,
        // SIGKILL, not SIGTERM: a child that traps TERM would never fire the callback and would pin the HTTP socket.
        killSignal: "SIGKILL",
        maxBuffer: 1024 * CLI_TEST_MAX_OUTPUT_KIB,
        env: cliProbeEnvironment(),
      },
      (err, stdout) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          // Node's err.code is an errno string only for spawn failures; a non-zero exit gives the status, a timeout null with killed.
          const exceededBuffer = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          const spawnFailure = typeof e.code === "string" && !exceededBuffer ? describeSpawnFailure(e, cli) : undefined;
          let message: string;
          let messageCode: EngineCliReason | undefined;
          if (exceededBuffer) {
            message = `\`${cli}\` produced more than ${CLI_TEST_MAX_OUTPUT_KIB} KiB of output during its version check. Run it with ${args[0]} on the server, then try again.`;
            messageCode = { code: "cli-test-output-limit", params: { cli, kilobytes: CLI_TEST_MAX_OUTPUT_KIB, ...(read ? { command: "info" as const } : {}) } };
          } else if (spawnFailure) {
            message = spawnFailure.message;
            messageCode = e.code === "ENOENT" ? { code: "cli-not-installed-recheck", params: { cli } }
              : e.code === "EACCES" || e.code === "EPERM" ? { code: "cli-not-executable-recheck", params: { cli } }
              : undefined;
          } else if (e.killed) {
            message = `\`${cli}\` version check timed out after ${CLI_TEST_TIMEOUT_SECONDS} seconds. Check it in a terminal on the server, then try again.`;
            messageCode = { code: "cli-version-timeout", params: { cli, seconds: CLI_TEST_TIMEOUT_SECONDS } };
          } else {
            const detail = (stderrOf(err) || "").slice(0, 200) || err.message.split("\n")[0];
            message = `\`${cli}\` exited with error ${String(e.code)} during its version check. Details: ${detail}`;
            messageCode = { code: "cli-test-exit-error", params: { cli, exitCode: String(e.code), detail } };
          }
          resolve({ ok: false, message, ...(messageCode ? { messageCode } : {}), ...(driver?.install && spawnFailure?.setup ? { install: clientInstall(driver.install) } : {}) });
          return;
        }
        const version = read ? read(stdout) : stdout.trim().split("\n")[0];
        if (version === null) return resolve({ ok: false, message: `${cli} info did not report a ${driver?.metadata.displayName ?? cli} version.`, messageCode: { code: "cli-not-engine", params: { cli, command: "info", engineName: driver?.metadata.displayName ?? cli } } });
        // An install command pasted as the path runs curl, which answers --version too: that is not this engine.
        const expected = driver?.metadata.cliVersion;
        if (expected && !expected.test(version)) return resolve({ ok: false, message: notThisCli(cli, driver.metadata.displayName), messageCode: notThisCliCode(cli, driver.metadata.displayName) });
        resolve({ ok: true, version });
      },
    );
  });
}

/** Only PATH: never hand inherited credentials to an arbitrary wrapper selected through Settings. */
export function cliProbeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath(), ...INSTALLED_COPY_ENV };
  stripWorkspaceCredentialEnv(env);
  stripCredentialEnv(env, [...PROVIDER_CREDENTIAL_ENV, ...BOX_ENV_OWN_ENGINE_ONLY]);
  return env;
}

function stderrOf(err: unknown): string {
  const s = (err as { stderr?: unknown }).stderr;
  return typeof s === "string" ? s : Buffer.isBuffer(s) ? s.toString("utf8") : "";
}
