// Settings → engines "Test": run a CLI's `--version` with only PATH, never inherited credentials.
import { PROVIDER_CREDENTIAL_ENV, stripCredentialEnv, stripWorkspaceCredentialEnv } from "./config.ts";
import { clientInstall } from "./contracts.ts";
import type { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { notThisCli, notThisCliCode } from "./drivers/acp/version-probe.ts";
import { augmentedPath } from "./env-path.ts";
import { describeSpawnFailure, execCli } from "./procs.ts";
import type { EngineCliReason } from "../shared/engine-cli-reason.ts";

/** `messageCode`: the English `message` as a code the desktop app translates, when there is one. */
type CliTestResult = { ok: boolean; version?: string; message?: string; messageCode?: EngineCliReason; install?: (typeof BUILT_IN_DRIVERS)[number]["install"] };

export async function testCliBinary(cli: string, driver: (typeof BUILT_IN_DRIVERS)[number] | undefined): Promise<CliTestResult> {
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
  return runVersion(cli, driver);
}

function runVersion(cli: string, driver: (typeof BUILT_IN_DRIVERS)[number] | undefined): Promise<CliTestResult> {
  return new Promise((resolve) => {
    execCli(
      cli,
      ["--version"],
      {
        timeout: 10_000,
        // SIGKILL, not SIGTERM: a child that traps TERM would never fire the callback and would pin the HTTP socket.
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 64,
        env: cliProbeEnvironment(),
      },
      (err, stdout) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          // Node's err.code is an errno string only for spawn failures; a non-zero exit gives the status, a timeout null with killed.
          const exceededBuffer = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          const spawnFailure = typeof e.code === "string" && !exceededBuffer ? describeSpawnFailure(e, cli) : undefined;
          const message = exceededBuffer
            ? "CLI test produced more than 64 KiB of output"
            : spawnFailure
              ? spawnFailure.message
              : e.killed
              ? "CLI test timed out after 10s"
              : `CLI exited with error ${String(e.code)}: ${(stderrOf(err) || "").slice(0, 200) || err.message.split("\n")[0]}`;
          resolve({ ok: false, message, ...(driver?.install && spawnFailure?.setup ? { install: clientInstall(driver.install) } : {}) });
          return;
        }
        const version = stdout.trim().split("\n")[0];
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
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath() };
  stripWorkspaceCredentialEnv(env);
  stripCredentialEnv(env, PROVIDER_CREDENTIAL_ENV);
  return env;
}

function stderrOf(err: unknown): string {
  const s = (err as { stderr?: unknown }).stderr;
  return typeof s === "string" ? s : Buffer.isBuffer(s) ? s.toString("utf8") : "";
}
