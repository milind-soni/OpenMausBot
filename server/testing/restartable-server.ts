// A real fake-engine server in a temporary home that can be stopped and started again on the same data and port, so a
// test can prove what survives a restart. Same environment as control-omb's launch: no user data, no developer CLIs.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { verificationServerArgs, verificationServerEnvironment } from "../../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./cleanup.ts";
import { hostTimeout } from "./host-timeout.ts";
import { freePortBlock } from "./ports.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLOCK = ["--import", pathToFileURL(join(ROOT, "server", "testing", "movable-clock.mjs")).href];

export interface RestartableServer {
  url: string;
  port: number;
  dataDir: string;
  logPath: string;
  /** The scripted engine's plan file (`room-plan.json`), present when launched with `scripted`. */
  planPath: string;
  /** The webhook receiver's base URL. */
  hooksUrl: string;
  stop(): Promise<void>;
  /** With `clock`: started with its clock that far ahead. */
  start(aheadMs?: number): Promise<void>;
  /** With `clock`: that long passes at once in the server, and every timer that falls due runs. */
  pass(ms: number): Promise<void>;
  /** Stop and delete the temporary home. */
  close(): Promise<void>;
}

/** `cloud`: a Cloud home's own OMB_CLOUD_* settings. `enterprise`: a stand-in enterprise layer and the key it accepts, such as tenant-licence.ts makes. */
export async function launchRestartableServer(options: { scripted?: boolean; clock?: boolean; cloud?: Record<string, string>; dataDirRoot?: string; env?: NodeJS.ProcessEnv; configure?: (config: Record<string, any>) => void; enterprise?: { dir: string; licenseKey: string } } = {}): Promise<RestartableServer> {
  const port = await freePortBlock([0, 1]);
  // Native browser daemons use UNIX sockets, and a macOS temp home can exceed their path limit.
  const dataDir = mkdtempSync(join(options.dataDirRoot ?? tmpdir(), "omb-restartable-"));
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const planPath = join(dataDir, "room-plan.json");
  if (options.scripted) writeFileSync(planPath, "{}");
  const config = { language: "en", instances: { claude: {
    driver: "claudeAgent", displayName: "Verification fixture", config: { cli: join(ROOT, "server", "testing", "fake-claude-cli.ts") },
    ...(options.scripted ? { environment: { FAKE_CLAUDE_ROOM_PLAN: planPath } } : {}),
  } } };
  options.configure?.(config);
  writeFileSync(join(dataDir, "config.json"), JSON.stringify(config, null, 2));
  // Kept after close, for a failed run's evidence.
  const evidenceDir = join(tmpdir(), "openmausbot-verification-evidence");
  mkdirSync(evidenceDir, { recursive: true });
  const logPath = join(evidenceDir, `restartable-${Date.now()}-${process.pid}.log`);
  const url = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;

  const start = async (aheadMs = 0) => {
    const env = verificationServerEnvironment(options.env ?? process.env, dataDir, port);
    Object.assign(env, options.cloud, aheadMs ? { OMB_TEST_CLOCK_AHEAD: String(aheadMs) } : {});
    if (options.enterprise) Object.assign(env, { OMB_ENTERPRISE_DIR: options.enterprise.dir, OMB_LICENSE_KEY: options.enterprise.licenseKey });
    const log = openSync(logPath, "a", 0o600);
    child = spawn(process.execPath, [...(options.clock ? CLOCK : []), ...verificationServerArgs(env)], { cwd: ROOT, env, stdio: ["ignore", log, log, ...(options.clock ? ["ipc" as const] : [])] });
    closeSync(log);
    const deadline = Date.now() + hostTimeout(30_000);
    for (;;) {
      if (child.exitCode !== null) throw new Error(`the server exited before it was ready; see ${logPath}`);
      try {
        const body = await (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).json() as { app?: string; pid?: number };
        if (body.app === "openmausbot" && body.pid === child.pid) return;
      } catch { /* not listening yet */ }
      if (Date.now() > deadline) throw new Error(`the server did not become ready; see ${logPath}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };
  const stop = async () => {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    child = undefined;
  };
  await start();
  return {
    url, port, dataDir, logPath, planPath, hooksUrl: `http://127.0.0.1:${port + 1}`,
    start, stop,
    pass: async (ms) => {
      const passed = once(child!, "message");
      child!.send(ms);
      await passed;
    },
    close: async () => { await stop(); await removeTempDir(dataDir); },
  };
}
