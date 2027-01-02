import fs from "node:fs";
import path from "node:path";

/** libuv looks names up on at most half of its pool's threads, 4 by default, and waits about 10 s for a name server that
 * doesn't answer: two such names hold up every other lookup, `localhost` too. Windows reads the size only as the process
 * starts. The marker tells the start file that the size is the desktop's, not the person's own. */
export const serverPoolEnvironment = (env = process.env) => env.UV_THREADPOOL_SIZE
  ? { OMB_DESKTOP_POOL_SIZE: "" }
  : { UV_THREADPOOL_SIZE: "16", OMB_DESKTOP_POOL_SIZE: "1" };

/** Node keys compile-cache entries by full path, and an AppImage or a translocated macOS app runs from a new path each launch: no cache there. */
export function serverChildLaunch({ resourcesPath, userData, env = process.env, exists = fs.existsSync }) {
  const serverDir = path.join(resourcesPath, "server");
  const bootstrap = path.join(serverDir, "desktop-entry.mjs");
  if (!exists(bootstrap)) return { entry: path.join(serverDir, "index.js"), compileCacheDir: null };
  const pathChangesEachLaunch = Boolean(env.APPIMAGE) || resourcesPath.includes("/AppTranslocation/");
  return {
    entry: bootstrap,
    compileCacheDir: pathChangesEachLaunch ? null : path.join(userData, "server-compile-cache"),
  };
}
