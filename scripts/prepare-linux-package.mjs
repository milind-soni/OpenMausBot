import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packageLinuxArch } from "./prepare-browser.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function prepareLinuxPackage({ platform = process.platform, arch = process.arch, env = process.env, spawn = spawnSync } = {}) {
  // Electron, browser and native modules are selected from the host architecture.
  // Cross-building from x64 would silently omit the target's staged resources.
  packageLinuxArch(platform, arch, { ...env, OMB_PACKAGE_LINUX_ARCH: "arm64" });
  for (const directory of [join(root, "dist-native", "cua-linux-x64"), join(root, "dist-native", "android-platform-tools", "linux")]) {
    rmSync(directory, { recursive: true, force: true });
  }
  return spawn("pnpm", ["package:prepare"], {
    env: { ...env, OMB_PACKAGE_LINUX_ARCH: "arm64", OMB_DUCKDB_ARCH: "arm64" },
    stdio: "inherit",
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = prepareLinuxPackage();
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
