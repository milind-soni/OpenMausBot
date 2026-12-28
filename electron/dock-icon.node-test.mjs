import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const mainSource = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
// A Windows checkout of it can have CRLF line endings.
const builderSource = readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");

// The one runtime dock-icon call; the packaged bundle's icon comes from Info.plist.
function dockIconCalls({ platform, isPackaged }) {
  const lines = mainSource.split("\n").filter((line) => line.includes("app.dock.setIcon("));
  assert.equal(lines.length, 1, "main.mjs calls app.dock.setIcon exactly once");
  const calls = [];
  const context = {
    process: { platform },
    app: { isPackaged, dock: { setIcon: (icon) => calls.push(icon) } },
    APP_ICON: "/resources/app-icon.png",
  };
  for (const line of lines) vm.runInNewContext(line, context);
  return calls;
}

test("packaged macOS keeps the bundle icon instead of overriding a Finder custom icon", () => {
  assert.deepEqual(dockIconCalls({ platform: "darwin", isPackaged: true }), []);
});

test("unpackaged macOS still sets the dock icon for dev runs", () => {
  assert.deepEqual(dockIconCalls({ platform: "darwin", isPackaged: false }), ["/resources/app-icon.png"]);
});

test("other platforms never touch the dock", () => {
  for (const platform of ["win32", "linux"]) {
    assert.deepEqual(dockIconCalls({ platform, isPackaged: false }), []);
    assert.deepEqual(dockIconCalls({ platform, isPackaged: true }), []);
  }
});

test("the macOS bundle declares its icon, so packaged builds do not need the runtime override", () => {
  const mac = builderSource.slice(builderSource.indexOf("\nmac:\n"));
  assert.ok(mac, "electron-builder.yml has a mac section");
  assert.match(mac, /\n\s+icon: build\/icon\.icns\b/, "mac.icon points at the bundled .icns");
});
