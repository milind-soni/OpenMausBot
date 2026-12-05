// Failures injected into the atomic write of bots.json and groups.json (server/atomic.ts writeWhole) at each point it can
// fail: opening the temp file, its fsync after the bytes are written, the rename, or just after the rename has replaced
// the file. node:fs is a built-in, so its named imports are live bindings: the functions are wrapped on the module object
// and published with syncBuiltinESMExports, which reaches atomic.ts however early it was loaded. A test calls
// installRegistryFaults() before driving and the uninstall it returns after; server/testing/registry-diff.ts arms one
// point at a time.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

export type RegistryFaultPoint = "open" | "fsync" | "rename" | "renamed";

const REGISTRY_FILE = /(?:^|[\\/])(?:bots|groups)\.json$/;
const REGISTRY_TEMP = /(?:^|[\\/])(?:bots|groups)\.json\.[^\\/]+\.tmp$/;

export const registryFaults = {
  installed: false,
  armed: null as RegistryFaultPoint | null,
  /** The temp file descriptors of registry writes, so the fsync of one can fail. */
  fds: new Set<number>(),
};

function fail(point: RegistryFaultPoint): never {
  registryFaults.armed = null; // once
  throw Object.assign(new Error(`injected registry write failure at ${point}`), { code: "EIO" });
}

type Fs = typeof fs;

/** Wraps openSync, fsyncSync and renameSync for registry files; the returned function puts the originals back. */
export function installRegistryFaults(): () => void {
  const original = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  const openSync = ((path: Parameters<Fs["openSync"]>[0], ...rest: unknown[]) => {
    const temp = typeof path === "string" && REGISTRY_TEMP.test(path);
    if (temp && registryFaults.armed === "open") fail("open");
    const fd = (original.openSync as (...args: unknown[]) => number)(path, ...rest);
    if (temp) registryFaults.fds.add(fd);
    return fd;
  }) as Fs["openSync"];
  const fsyncSync = ((fd: number) => {
    if (registryFaults.fds.delete(fd) && registryFaults.armed === "fsync") fail("fsync");
    return original.fsyncSync(fd);
  }) as Fs["fsyncSync"];
  const renameSync = ((from: Parameters<Fs["renameSync"]>[0], to: Parameters<Fs["renameSync"]>[1]) => {
    const registry = typeof to === "string" && REGISTRY_FILE.test(to);
    if (registry && registryFaults.armed === "rename") fail("rename");
    original.renameSync(from, to);
    if (registry && registryFaults.armed === "renamed") fail("renamed");
  }) as Fs["renameSync"];
  Object.assign(fs, { openSync, fsyncSync, renameSync });
  syncBuiltinESMExports();
  registryFaults.installed = true;
  return () => {
    Object.assign(fs, original);
    syncBuiltinESMExports();
    registryFaults.installed = false;
    registryFaults.armed = null;
    registryFaults.fds.clear();
  };
}
