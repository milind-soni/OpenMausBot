// The Mac's "Pinned widget" extension and its widget-sync helper (native/widgets), built universal and ad-hoc signed.
// scripts/after-sign-widgets.mjs puts them in the packaged app under the app's own signature.
//   node electron/build-widgets.mjs                                  build what ships
//   node electron/build-widgets.mjs --preview <home-widgets.json> <out-dir>   draw a store file's newest widget as PNGs
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { macWidgetList } from "./mac-widgets.mjs";

const projectDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "native", "widgets");
const products = path.join(projectDir, "build", "Release");

export const widgetExtension = path.join(products, "PinnedWidget.appex");
export const widgetSyncBinary = path.join(products, "widget-sync");

function newestSource(dir = projectDir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "build") continue;
    const full = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestSource(full) : statSync(full).mtimeMs);
  }
  return newest;
}

function build(targets) {
  // An Xcode project, not SwiftPM: only Xcode writes the Metadata.appintents the widget's "Widget" setting needs.
  execFileSync("xcodebuild", [
    "-project", path.join(projectDir, "MausWidgets.xcodeproj"), ...targets.flatMap((target) => ["-target", target]), "-configuration", "Release",
    "ARCHS=arm64 x86_64", "ONLY_ACTIVE_ARCH=NO", `SYMROOT=${path.join(projectDir, "build")}`, "-quiet", "build",
  ], { stdio: "inherit", timeout: 900_000, windowsHide: true });
}

/** Builds the extension and the helper unless both are newer than every source. */
export function buildWidgets({ force = true } = {}) {
  const binaries = [path.join(widgetExtension, "Contents", "MacOS", "PinnedWidget"), widgetSyncBinary];
  if (!force && binaries.every((file) => existsSync(file) && statSync(file).mtimeMs >= newestSource())) return;
  build(["PinnedWidget", "widget-sync"]);
  for (const binary of binaries) {
    const archs = execFileSync("lipo", ["-archs", binary], { timeout: 60_000, windowsHide: true }).toString();
    if (!archs.includes("arm64") || !archs.includes("x86_64")) throw new Error(`${binary} is not universal: ${archs.trim()}`);
  }
  if (!existsSync(path.join(widgetExtension, "Contents", "Resources", "Metadata.appintents"))) throw new Error("the widget extension has no Metadata.appintents");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, store, out] = process.argv.slice(2);
  if (mode === "--preview" && store && out) {
    build(["widget-preview"]);
    const list = path.join(mkdtempSync(path.join(tmpdir(), "widget-preview-")), "widgets.json");
    writeFileSync(list, JSON.stringify(macWidgetList(JSON.parse(readFileSync(store, "utf8")).widgets, { empty: "Ask a bot to make you a widget", newest: "Newest" })));
    execFileSync(path.join(products, "widget-preview"), [list, out], { stdio: "inherit", timeout: 60_000, windowsHide: true });
  } else buildWidgets();
}
