import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createMacPermissionPrompts } from "./mac-permission-prompts.mjs";
import { createPointAndAsk } from "./point-main.mjs";

test("defaults to enabled and persists the opt-out choice across restarts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-mac-prompts-"));
  const file = path.join(dir, "nested", "mac-permission-prompts.json");
  try {
    const first = createMacPermissionPrompts({ file });
    assert.equal(first.disabled(), false);

    assert.equal(first.setDisabled(true), true);
    assert.equal(first.disabled(), true);

    const reopened = createMacPermissionPrompts({ file });
    assert.equal(reopened.disabled(), true);

    assert.equal(reopened.setDisabled(false), false);
    assert.equal(createMacPermissionPrompts({ file }).disabled(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("treats malformed or unexpected file contents as prompts enabled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-mac-prompts-bad-"));
  const file = path.join(dir, "mac-permission-prompts.json");
  try {
    fs.writeFileSync(file, "{not valid json");
    assert.equal(createMacPermissionPrompts({ file }).disabled(), false);

    fs.writeFileSync(file, JSON.stringify({ disabled: "yes" }));
    assert.equal(createMacPermissionPrompts({ file }).disabled(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("propagates write failures so callers do not publish an unsaved preference", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-mac-prompts-err-"));
  try {
    // Pointing the file path at an existing directory guarantees writeFileSync throws (EISDIR).
    assert.throws(() => createMacPermissionPrompts({ file: dir }).setDisabled(true));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Show and tell suppresses macOS Accessibility and Screen Recording prompts and restores Allow when re-enabled", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-point-prompts-"));
  const commands = [];
  let openedAccessibility = 0;
  let openedScreen = 0;
  let spawns = 0;
  let helperProc;
  let promptsDisabled = true;
  let trusted = false;
  const flagRead = Promise.withResolvers();
  const spawned = Promise.withResolvers();
  const firstAccess = Promise.withResolvers();
  const logProcessed = Promise.withResolvers();
  class FakeWin {
    static getAllWindows() { return []; }
    constructor() {
      this.events = new EventEmitter();
      const mainFrame = { url: "http://127.0.0.1:8799/point" };
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame,
        sent: [],
        send: (...args) => {
          this.webContents.sent.push(args);
          if (args[0] === "point-card:access") firstAccess.resolve(args);
        },
        getURL: () => mainFrame.url,
        setWindowOpenHandler() {},
      });
    }
    on(...args) { this.events.on(...args); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection() {}
    setBounds() {}
    getBounds() { return { x: 0, y: 0, width: 300, height: 76 }; }
    showInactive() {}
    hide() {}
    isVisible() { return true; }
    loadURL() { queueMicrotask(() => this.webContents.emit("did-finish-load")); return Promise.resolve(); }
    isDestroyed() { return false; }
    destroy() {}
    getMediaSourceId() { return "window:1:0"; }
  }
  let card;
  class TrackedWin extends FakeWin {
    constructor() { super(); card = this; }
  }
  const spawn = () => {
    spawns += 1;
    const stdout = new PassThrough();
    const stdin = Object.assign(new EventEmitter(), { write: (line) => commands.push(JSON.parse(line.trim())), end() {} });
    helperProc = Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough(), stdin, kill() {} });
    spawned.resolve(helperProc);
    return helperProc;
  };
  const point = createPointAndAsk({
    BrowserWindow: TrackedWin,
    screen: { getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } }] },
    request: async () => {
      const response = new Response(JSON.stringify({ features: { pointAndAsk: true } }), { status: 200 });
      const readJson = response.json.bind(response);
      response.json = async () => {
        const data = await readJson();
        queueMicrotask(() => flagRead.resolve());
        return data;
      };
      return response;
    },
    origin: () => "http://127.0.0.1:8799",
    available: () => true,
    helperPath: () => "/app/pointer-helper",
    isTrusted: () => trusted,
    openAccessibility: () => { openedAccessibility += 1; },
    openScreenRecording: () => { openedScreen += 1; },
    permissionPromptsDisabled: () => promptsDisabled,
    log: (line) => { if (line.includes("prompts-checked")) logProcessed.resolve(); },
    spawn,
    tmpdir: dir,
    env: {},
    packaged: true,
  });
  try {
    // Without Accessibility and with prompts disabled, the helper does not start (no Accessibility Allow chip).
    point.start();
    await flagRead.promise;
    assert.equal(point.state().enabled, true);
    assert.equal(point.running(), false);
    assert.equal(spawns, 0);

    // When Accessibility is already granted, Show and tell runs while suppressing Screen Recording prompts.
    trusted = true;
    point.syncPermissionPrompts();
    await spawned.promise;
    assert.equal(spawns, 1);

    helperProc.stdout.write(JSON.stringify({ type: "ready", protocol: 3, accessibility: true, screenRecording: false }) + "\n");
    assert.deepEqual(await firstAccess.promise, ["point-card:access", { screenRecording: false, asked: true }]);

    helperProc.stdout.write(JSON.stringify({ type: "allow" }) + "\n");
    helperProc.stdout.write(JSON.stringify({ type: "log", message: "prompts-checked" }) + "\n");
    card.webContents.emit("ipc-message", { senderFrame: card.webContents.mainFrame }, "point-card:allow-screen");
    await logProcessed.promise;
    assert.equal(openedAccessibility, 0);
    assert.equal(openedScreen, 0);
    assert.equal(commands.some((cmd) => cmd.type === "ask-screen-access"), false);

    // Turning prompts back on refreshes the popup access state so Allow becomes available again.
    promptsDisabled = false;
    point.syncPermissionPrompts();
    assert.deepEqual(
      card.webContents.sent.findLast(([channel]) => channel === "point-card:access"),
      ["point-card:access", { screenRecording: false, asked: false }],
    );
  } finally {
    point.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
