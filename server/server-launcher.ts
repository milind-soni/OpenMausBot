// Container entry: restarts the server in place on RESTART_EXIT_CODE, so a restart the server asks for keeps the container.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { boxMemory, heapSizeArgs, type BoxMemory } from "./box-memory.ts";
import { containerInit, execUnderInit, UNDER_IMAGE_INIT } from "./container-init.ts";
import { defaultDataDir, type DataHomes } from "./data-dir.ts";
import { clearRecordsFromEarlierRunOfThisContainer } from "./data-dir-lease.ts";
import { restartLine, restartPolicy } from "./restart.ts";

/** The server's heap sized to the container's memory limit, run through the bootstrap that keeps Node's compile cache on
 * the data volume, so a restarted container reuses the compiled bundle. */
export function serverCommand(here: string, env: NodeJS.ProcessEnv, options: { exists?: (path: string) => boolean; box?: BoxMemory; homes?: DataHomes } = {}) {
  const bootstrap = join(here, "desktop-entry.mjs");
  const cached = (options.exists ?? existsSync)(bootstrap);
  const dataDir = defaultDataDir(env, options.homes?.under, options.homes?.realHome);
  return {
    args: [...heapSizeArgs((options.box ?? boxMemory()).cgroupLimit, env.NODE_OPTIONS), cached ? bootstrap : join(here, "index.js")],
    env: cached ? { ...env, OMB_SERVER_COMPILE_CACHE: join(dataDir, "cache", "node-compile") } : env,
  };
}

export function superviseServer(start: () => ChildProcess, options: { signals?: Pick<NodeJS.Process, "on" | "off">; now?: () => number; platform?: NodeJS.Platform } = {}): Promise<number> {
  const signals = options.signals ?? process, now = options.now ?? Date.now, platform = options.platform ?? process.platform;
  return new Promise((done) => {
    let child: ChildProcess, stopping = false, waiting: ReturnType<typeof setTimeout> | undefined;
    const policy = restartPolicy(now);
    const pass = (signal: NodeJS.Signals) => () => { stopping = true; if (waiting) { clearTimeout(waiting); waiting = undefined; finish(0); } else child.kill(signal); };
    const onTerm = pass("SIGTERM"), onInt = pass("SIGINT");
    const onHup = () => { if (!waiting && !stopping) try { child.kill("SIGHUP"); } catch {} };
    const finish = (code: number) => { signals.off("SIGTERM", onTerm); signals.off("SIGINT", onInt); if (platform !== "win32") signals.off("SIGHUP", onHup); done(code); };
    // Stopped while waiting to start again after a crash: there is no server to pass the signal to.
    const run = () => {
      waiting = undefined;
      child = start();
      child.once("error", () => finish(1));
      child.once("exit", (code, signal) => {
        if (policy.again(code, stopping, signal)) {
          console.log(restartLine(code, policy.delayMs()));
          if (policy.delayMs() > 0) waiting = setTimeout(run, policy.delayMs());
          else run();
          return;
        }
        finish(code ?? (stopping && (signal === "SIGTERM" || signal === "SIGINT") ? 0 : 1));
      });
    };
    signals.on("SIGTERM", onTerm);
    signals.on("SIGINT", onInt);
    if (platform !== "win32") signals.on("SIGHUP", onHup);
    run();
  });
}

/** Node names the entry by its real path, so compare real paths (a macOS temp folder is reached through a link). */
function isEntry(): boolean {
  try { return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]!))).href; } catch { return false; }
}

if (isEntry()) {
  // First, before anything this run would do twice: as process 1, hand that place to the image's tini.
  const init = containerInit();
  if (init.line) console.warn(init.line);
  if (init.exec) execUnderInit(init.exec);
  delete process.env[UNDER_IMAGE_INIT];
  const dataDir = defaultDataDir(process.env);
  try {
    // A container starts with nothing of its own running: a lease its earlier run left is a dead server's.
    for (const { path, pid } of clearRecordsFromEarlierRunOfThisContainer(dataDir)) console.log(`Removed ${path}, left by this container's server (process ${pid}) when it stopped without closing.`);
  } catch (error) {
    console.warn(`The data folder's lease could not be checked: ${error instanceof Error ? error.message : String(error)}`);
  }
  const server = serverCommand(dirname(fileURLToPath(import.meta.url)), process.env);
  void superviseServer(() => spawn(process.execPath, server.args, { stdio: "inherit", env: server.env })).then((code) => { process.exitCode = code; });
}
