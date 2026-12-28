import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { withPlacePage } from "./place-page-test-fixture.mjs";

test("a navigation retires the launch recovery, except the recovery's own", async () => {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const start = source.indexOf("function navigateMainWindow(");
  assert.ok(start > 0);
  const close = /\r?\n\}\r?\n/.exec(source.slice(start)); // a Windows checkout ends lines with \r\n
  const end = start + close.index + close[0].length;
  const calls = [];
  const context = vm.createContext({
    homeWindow: { cancel: () => calls.push("cancel") },
    mainWindow: { isDestroyed: () => false, webContents: { loadURL: async (url) => { calls.push(`load:${url}`); } } },
  }); withPlacePage(context);
  vm.runInContext(`${source.slice(start, end)}; this.navigateMainWindow = navigateMainWindow;`, context);
  await context.navigateMainWindow("https://studio.example.test/");
  assert.deepEqual(calls, ["cancel", "load:https://studio.example.test/"], "a place opened on purpose takes the window back");
  calls.length = 0;
  await context.navigateMainWindow("https://garage.example.test/", true);
  assert.deepEqual(calls, ["load:https://garage.example.test/"], "the recovery's own way back is not a choice");
});

test("the window's page keeps another origin's page from framing this app or a saved server", () => {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf('  page.on("will-frame-navigate", (details) => {');
  assert.ok(start > 0);
  const end = source.indexOf("\n  });\n", start) + 6;
  const shown = { url: "https://other.example.test/page" };
  let handler = null;
  const context = vm.createContext({
    page: { on: (name, listener) => { if (name === "will-frame-navigate") handler = listener; }, getURL: () => shown.url },
    URL, appFrameNavigationAllowed: () => true, rendererOrigin: () => "http://127.0.0.1:8799", allowedOrigins: () => new Set(["https://saved.example.test"]),
    environmentsState: {}, slog: () => {},
  });
  vm.runInContext(source.slice(start, end), context);
  const blocked = (url) => { let prevented = false; handler({ isMainFrame: false, url, preventDefault: () => { prevented = true; } }); return prevented; };
  assert.equal(blocked("http://127.0.0.1:8799/"), true, "this app's own server");
  assert.equal(blocked("https://saved.example.test/x"), true, "a saved server");
  assert.equal(blocked("https://elsewhere.example.test/"), false);
  shown.url = "https://saved.example.test/chat";
  assert.equal(blocked("https://saved.example.test/frame"), false, "a page may frame its own origin");
});
