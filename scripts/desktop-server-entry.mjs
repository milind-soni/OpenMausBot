// The packaged desktop and the container launcher run this instead of index.js: it turns on Node's
// on-disk compile cache for this process, so a relaunch reuses the compiled
// bundle, then runs the server unchanged. Copied, not bundled: bundling would
// inline index.js.
import module from "node:module";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, stat, unlink, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const cacheRoot = process.env.OMB_SERVER_COMPILE_CACHE;
// Engine CLIs, MCP servers and terminals the server spawns must not inherit
// it. enableCompileCache does not set NODE_COMPILE_CACHE, so they inherit
// nothing from this.
delete process.env.OMB_SERVER_COMPILE_CACHE;
// libuv reads the size as its first task is queued. Programs the server starts must not inherit the desktop's.
if (process.env.OMB_DESKTOP_POOL_SIZE) {
  stat(import.meta.filename, () => {});
  delete process.env.UV_THREADPOOL_SIZE;
}
delete process.env.OMB_DESKTOP_POOL_SIZE;

let enabled = false;
if (cacheRoot) {
  try {
    enabled = module.enableCompileCache(cacheRoot).status === module.constants.compileCacheStatus.ENABLED;
  } catch {
  }
}

await import("./index.js");

// Node writes new entries when the process exits normally; a crash or a
// Windows kill skips that, so write them once the server is up. Then drop
// caches of other Node versions (one is left behind by each Electron
// upgrade) that no launch has used for a day. Of all directories, only
// `v<node version>-...` ones inside the cache root Node reports are ever removed.
if (enabled) {
  setTimeout(() => {
    try {
      module.flushCompileCache();
      const current = module.getCompileCacheDir();
      if (dirname(current) !== resolve(cacheRoot)) return;
      const now = new Date();
      utimesSync(current, now, now);
      for (const name of readdirSync(cacheRoot)) {
        if (name === basename(current) || !/^v\d+\.\d+\.\d+-/.test(name)) continue;
        const stale = join(cacheRoot, name);
        const stat = lstatSync(stale);
        if (stat.isDirectory() && now - stat.mtimeMs > 24 * 60 * 60 * 1000) {
          rmSync(stale, { recursive: true, force: true });
        }
      }
      dropEntriesOfEarlierBuilds(current);
    } catch {
    }
  }, 10_000).unref();
}

// Node 24 names an entry with a hash of its file's path, in hexadecimal, and never deletes one.
function dropEntriesOfEarlierBuilds(folder) {
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8"));
  const stamp = join(folder, "omb-version");
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === version) return;
  writeFileSync(stamp, version);
  const writtenByThisProcess = (entry) => lstatSync(entry).mtimeMs >= performance.timeOrigin;
  for (const name of readdirSync(folder)) {
    const entry = join(folder, name);
    if (/^[0-9a-f]{1,8}$/.test(name) && !writtenByThisProcess(entry)) unlink(entry, () => {});
  }
}
