// The Pointer helper (native/pointer) as an app bundle, so macOS reads its Info.plist; Electron starts its binary
// directly, which keeps it under this app's own Accessibility and Screen Recording grants.
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const electronDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.dirname(electronDir);
const packageDir = path.join(projectDir, "native", "pointer");

export const pointerHelperBundle = path.join(electronDir, "resources", "OpenMausBot Pointer.app");
export const pointerHelperBinary = path.join(pointerHelperBundle, "Contents", "MacOS", "pointer-helper");

function newestSource(dir = packageDir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "Tests") continue;
    const full = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestSource(full) : statSync(full).mtimeMs);
  }
  return newest;
}

/** Whether the development bundle is missing or older than any of its sources. */
export function pointerHelperStale() {
  return !existsSync(pointerHelperBinary) || statSync(pointerHelperBinary).mtimeMs < newestSource();
}

/** One build of the helper; the path of the binary it made. */
function built(args) {
  execFileSync("swift", args, { stdio: "inherit", timeout: 900_000 });
  return path.join(execFileSync("swift", [...args, "--show-bin-path"], { timeout: 120_000 }).toString().trim(), "pointer-helper");
}

/** `development`: this Mac's own architecture, unoptimised; otherwise universal, like the speech helper, since it
 * rides in both the arm64 and the x64 app. Each architecture is built on its own and the two are joined: SwiftPM's
 * multi-architecture build refuses the speech package, which names one target in two products. */
export function buildPointerHelper({ development = false } = {}) {
  // A release builds exactly the package versions Package.resolved pins.
  const base = ["build", "--package-path", packageDir, "-c", development ? "debug" : "release", "--product", "pointer-helper", ...(development ? [] : ["--only-use-versions-from-resolved-file"])];
  const slices = development ? [built(base)] : ["arm64", "x86_64"].map((arch) => built([...base, "--arch", arch]));
  rmSync(pointerHelperBundle, { recursive: true, force: true });
  mkdirSync(path.dirname(pointerHelperBinary), { recursive: true });
  copyFileSync(path.join(packageDir, "Info.plist"), path.join(pointerHelperBundle, "Contents", "Info.plist"));
  if (development) copyFileSync(slices[0], pointerHelperBinary);
  else execFileSync("lipo", ["-create", ...slices, "-output", pointerHelperBinary], { stdio: "inherit", timeout: 60_000 });
  if (!development) {
    const archs = execFileSync("lipo", ["-archs", pointerHelperBinary], { timeout: 60_000 }).toString();
    if (!archs.includes("arm64") || !archs.includes("x86_64")) throw new Error(`pointer helper is not universal: ${archs.trim()}`);
  }
  // Ad-hoc signed for development; electron-builder signs it again with the app.
  execFileSync("codesign", ["--force", "--sign", "-", "--options", "runtime", pointerHelperBundle], { stdio: "inherit", timeout: 30_000 });
}

/** The development bundle, built first in a child process when stale, so the app's main process never waits on swift. */
export function developmentPointerHelper() {
  if (!pointerHelperStale()) return Promise.resolve(pointerHelperBinary);
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [fileURLToPath(import.meta.url), "--development"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 900_000 }, error => {
      if (error) reject(error);
      else resolve(pointerHelperBinary);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildPointerHelper({ development: process.argv.includes("--development") });
}
