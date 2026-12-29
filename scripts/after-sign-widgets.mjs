// Puts the Mac's "Pinned widget" extension and its widget-sync helper (native/widgets) into the signed app.
// It runs after signing because electron-builder signs nothing under Contents/PlugIns, and because the App Group
// both binaries share is named after the team that signed the app: <team>.<app id>.widgets, so a build under another
// name (a side-by-side test build) never reads the real app's widgets.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildWidgets, widgetExtension, widgetSyncBinary } from "../electron/build-widgets.mjs";

const run = (file, args) => execFileSync(file, args, { stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 }).toString();

const entitlements = (values) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${values}</dict></plist>
`;

export function installWidgets(app, appId) {
  // codesign prints a signature's description on stderr.
  const signature = spawnSync("codesign", ["-d", "--verbose=2", app], { encoding: "utf8", timeout: 60_000 }).stderr ?? "";
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(signature)?.[1];
  if (!team) {
    console.log("  • widgets left out: the app is not signed by a team, so it has no App Group to share with a widget");
    return;
  }
  buildWidgets({ force: false });
  const scratch = mkdtempSync(path.join(tmpdir(), "widgets-sign-"));
  try {
    // The certificate's own hash, not its name: two certificates in a keychain can share a name.
    run("codesign", ["-d", `--extract-certificates=${path.join(scratch, "cert")}`, app]);
    const identity = createHash("sha1").update(readFileSync(path.join(scratch, "cert0"))).digest("hex").toUpperCase();
    const appEntitlements = path.join(scratch, "app.plist");
    writeFileSync(appEntitlements, run("codesign", ["-d", "--entitlements", "-", "--xml", app]));

    const extension = path.join(app, "Contents", "PlugIns", "PinnedWidget.appex");
    const helper = path.join(app, "Contents", "MacOS", "widget-sync");
    rmSync(extension, { recursive: true, force: true });
    cpSync(widgetExtension, extension, { recursive: true });
    copyFileSync(widgetSyncBinary, helper);
    // macOS only loads an extension whose id starts with its app's.
    const appInfo = path.join(app, "Contents", "Info.plist"), extensionInfo = path.join(extension, "Contents", "Info.plist");
    run("plutil", ["-replace", "CFBundleIdentifier", "-string", `${appId}.widgets`, extensionInfo]);
    // The widget gallery lists the extension under its own display name.
    for (const [from, to] of [["CFBundleName", "CFBundleDisplayName"], ["CFBundleShortVersionString", "CFBundleShortVersionString"], ["CFBundleVersion", "CFBundleVersion"]]) {
      run("plutil", ["-replace", to, "-string", run("plutil", ["-extract", from, "raw", appInfo]).trim(), extensionInfo]);
    }

    const group = `<key>com.apple.security.application-groups</key><array><string>${team}.${appId}.widgets</string></array>`;
    const extensionEntitlements = path.join(scratch, "extension.plist"), helperEntitlements = path.join(scratch, "helper.plist");
    writeFileSync(extensionEntitlements, entitlements(`<key>com.apple.security.app-sandbox</key><true/>${group}`));
    writeFileSync(helperEntitlements, entitlements(group));
    const sign = ["--force", "--sign", identity, "--options", "runtime", signature.includes("\nTimestamp=") ? "--timestamp" : "--timestamp=none"];
    run("codesign", [...sign, "--entitlements", extensionEntitlements, extension]);
    // Signed as the app itself, so the system takes its reload request as the app's.
    run("codesign", [...sign, "--identifier", appId, "--entitlements", helperEntitlements, helper]);
    // The app's seal covers what it contains, so it is signed again, as electron-builder signed it.
    run("codesign", [...sign, "--entitlements", appEntitlements, app]);
    run("codesign", ["--verify", "--deep", "--strict", app]);
    console.log(`  • widgets signed for ${team}.${appId}.widgets`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export default function afterSign(context) {
  if (context.electronPlatformName !== "darwin") return;
  installWidgets(path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`), context.packager.appInfo.id);
}
