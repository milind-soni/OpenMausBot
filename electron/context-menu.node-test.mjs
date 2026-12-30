import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { installMediaClicks, contextMenuTemplate, createMediaDownloads, fileLink, mediaCopyName, mediaLink, savedName } from "./context-menu.mjs";

const CLOUD = "https://bright-otter.mausbot.cloud";
const VIDEO = `${CLOUD}/api/threads/t1/messages/m1/file?media=${"a".repeat(43)}`;
const editFlags = { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: true };
const base = { mediaType: "none", srcURL: "", hasImageContents: false, linkURL: "", isEditable: false, misspelledWord: "", dictionarySuggestions: [], selectionText: "", x: 12, y: 34, editFlags, pageURL: `${CLOUD}/` };

function harness(platform = "darwin") {
  const calls = [];
  let spellcheckEnabled = true;
  const webContents = {
    session: {
      isSpellCheckerEnabled: () => spellcheckEnabled,
      setSpellCheckerEnabled: (enabled) => { spellcheckEnabled = enabled; },
    },
    copyImageAt: (x, y) => calls.push(["copyImageAt", x, y]),
    downloadURL: (url) => calls.push(["downloadURL", url]),
    reload: () => calls.push(["reload"]),
    replaceMisspelling: (word) => calls.push(["replaceMisspelling", word]),
    paste: () => calls.push(["paste"]),
  };
  const clipboard = { writeText: (text) => calls.push(["writeText", text]), availableFormats: () => [], readImage: () => ({ isEmpty: () => true }) };
  const downloads = { start: (contents, url, mode) => { assert.equal(contents, webContents); calls.push(["download", url, mode]); return true; } };
  const menu = (params) => contextMenuTemplate({ ...base, ...params }, { webContents, clipboard, downloads, platform });
  return { calls, menu };
}

const labels = (items) => items.map((item) => item.type === "separator" ? "---" : item.label);
const click = (items, label) => items.find((item) => item.label === label).click();

test("a picture offers copy, Save Image As and Open in Default App through the window's session", () => {
  const { calls, menu } = harness();
  const items = menu({ mediaType: "image", hasImageContents: true, srcURL: `${CLOUD}/api/attachments/shot.png` });
  assert.deepEqual(labels(items), ["Copy Image", "Save Image As…", "Open in Default App"]);
  click(items, "Copy Image");
  click(items, "Save Image As…");
  click(items, "Open in Default App");
  assert.deepEqual(calls, [
    ["copyImageAt", 12, 34],
    ["download", `${CLOUD}/api/attachments/shot.png`, "save"],
    ["download", `${CLOUD}/api/attachments/shot.png`, "open"],
  ]);
});

test("a video or audio player offers Save As and Open in Default App for its streamed link or blob", () => {
  const { calls, menu } = harness();
  const video = menu({ mediaType: "video", srcURL: VIDEO });
  assert.deepEqual(labels(video), ["Save Video As…", "Open in Default App"]);
  click(video, "Open in Default App");
  assert.deepEqual(calls, [["download", VIDEO, "open"]]);
  assert.deepEqual(labels(menu({ mediaType: "audio", srcURL: `blob:${CLOUD}/0f8e` })), ["Save Audio As…", "Open in Default App"]);
});

test("media the session cannot download falls back to the plain menu instead of a dead right-click", () => {
  const { menu } = harness();
  assert.deepEqual(labels(menu({ mediaType: "video", srcURL: "file:///etc/passwd" })), ["Copy", "Select All", "---", "Reload"]);
  assert.deepEqual(labels(menu({ mediaType: "image", hasImageContents: true, srcURL: "" })), ["Copy Image"]);
});

test("a link keeps Copy Link and the text menu, and gains Save Link As only when it names a file", () => {
  const { calls, menu } = harness();
  const file = menu({ linkURL: "https://example.com/files/report.pdf" });
  assert.deepEqual(labels(file), ["Copy Link", "Save Link As…", "---", "Undo", "Redo", "---", "Cut", "Copy", "Paste", "Paste and Match Style", "---", "Select All"]);
  click(file, "Copy Link");
  click(file, "Save Link As…");
  assert.deepEqual(calls, [["writeText", "https://example.com/files/report.pdf"], ["download", "https://example.com/files/report.pdf", "save"]]);
  assert.deepEqual(labels(menu({ linkURL: "https://example.com/about" })).slice(0, 2), ["Copy Link", "---"]);
  assert.equal(fileLink("https://example.com/index.html"), false);
  assert.equal(fileLink(`${CLOUD}/api/threads/t1/messages/m1/file`), true);
  assert.equal(fileLink("openmausbot://bot/abc.def"), false);
  assert.equal(fileLink("mailto:someone@example.com"), false);
});

test("a link to a picture, video or audio file, or a chat player's link, also opens in the default app", () => {
  const { calls, menu } = harness();
  const items = menu({ linkURL: VIDEO });
  assert.deepEqual(labels(items).slice(0, 4), ["Copy Link", "Save Link As…", "Open in Default App", "---"]);
  click(items, "Open in Default App");
  assert.deepEqual(calls, [["download", VIDEO, "open"]]);
  assert.equal(mediaLink("https://example.com/clips/demo.MOV"), true);
  assert.equal(mediaLink("https://example.com/photo.jpeg"), true);
  assert.equal(mediaLink("https://example.com/files/report.pdf"), false);
  assert.equal(mediaLink(`${CLOUD}/api/threads/t1/messages/m1/file`), false);
  assert.equal(mediaLink("https://example.com/watch?v=1"), false);
});

test("a link whose percent-encoding is malformed answers false instead of throwing", () => {
  const { menu } = harness();
  assert.equal(mediaLink(`${CLOUD}/api/attachments/%E0%A4%A`), false);
  assert.equal(mediaLink(`${CLOUD}/api/attachments/%zz`), false);
  const items = labels(menu({ linkURL: `${CLOUD}/api/attachments/%E0%A4%A` }));
  assert.equal(items[0], "Copy Link");
  assert.equal(items.includes("Open in Default App"), false);
});

test("an editable field and a spelling mistake keep the existing menu", () => {
  const { calls, menu } = harness();
  const editable = menu({ isEditable: true, editFlags: { ...editFlags, canCopy: true, canPaste: true } });
  assert.deepEqual(labels(editable), ["Undo", "Redo", "---", "Cut", "Copy", "Paste", "Paste and Match Style", "---", "Select All"]);
  assert.equal(editable.find((item) => item.label === "Paste").role, "paste");
  const spelling = menu({ isEditable: true, misspelledWord: "teh", dictionarySuggestions: ["the", "tea", "ten", "tech", "tee", "toe"] });
  assert.deepEqual(labels(spelling).slice(0, 6), ["the", "tea", "ten", "tech", "tee", "---"]);
  click(spelling, "the");
  assert.deepEqual(calls, [["replaceMisspelling", "the"]]);
  assert.deepEqual(labels(menu({ selectionText: "words" })).at(-1), "Select All");
});

test("a plain spot answers with Copy, Select All and Reload", () => {
  const { calls, menu } = harness();
  const items = menu({});
  assert.deepEqual(labels(items), ["Copy", "Select All", "---", "Reload"]);
  assert.equal(items[0].enabled, false);
  click(items, "Reload");
  assert.deepEqual(calls, [["reload"]]);
});

for (const platform of ["win32", "linux"]) {
  test(`the ${platform} editable menu can turn session spellchecking off and back on`, () => {
    const { menu } = harness(platform);
    const spellcheck = () => menu({ isEditable: true }).find((item) => item.label === "Check Spelling");

    assert.equal(spellcheck().type, "checkbox");
    assert.equal(spellcheck().checked, true);
    spellcheck().click();
    assert.equal(spellcheck().checked, false);
    spellcheck().click();
    assert.equal(spellcheck().checked, true);
    assert.equal(menu({ selectionText: "words" }).some((item) => item.label === "Check Spelling"), false);
  });
}

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-context-menu-"));
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function downloadItem({ url = VIDEO, filename = "file", mime = "video/mp4" } = {}) {
  const item = new EventEmitter();
  Object.assign(item, {
    savePath: null, dialogOptions: null, cancelled: false,
    getURL: () => url, getURLChain: () => [url], getFilename: () => filename, getMimeType: () => mime,
    setSavePath(file) { this.savePath = file; },
    setSaveDialogOptions(options) { this.dialogOptions = options; },
    cancel() { this.cancelled = true; },
  });
  return item;
}

function mediaDownloads(dir, clock = { now: 1_000 }, inspectMedia) {
  const opened = [], told = [], fetched = [];
  const downloads = createMediaDownloads({
    dialog: { showMessageBox: async (options) => told.push(options) },
    shell: { openPath: async (file) => { opened.push(file); return ""; } },
    openDir: () => path.join(dir, "open"),
    downloadsDir: () => path.join(dir, "Downloads"),
    now: () => clock.now,
    inspectMedia,
  });
  const webContents = { downloadURL: (url) => fetched.push(url) };
  return { downloads, webContents, opened, told, fetched, clock };
}

test("Save As asks where to save, named for the video's type, and leaves other downloads to the app", () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents, fetched } = mediaDownloads(dir);
    assert.equal(downloads.claim(downloadItem()), false);
    assert.equal(downloads.start(webContents, VIDEO, "save"), true);
    assert.deepEqual(fetched, [VIDEO]);
    const item = downloadItem();
    assert.equal(downloads.claim(item), true);
    assert.equal(item.savePath, null);
    assert.deepEqual(item.dialogOptions, { defaultPath: path.join(dir, "Downloads", "file.mp4") });
    assert.equal(downloads.claim(downloadItem()), false);
  } finally {
    done();
  }
});

test("Open in Default App saves a private copy with its type's extension, then opens it", async () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents, opened } = mediaDownloads(dir);
    downloads.start(webContents, VIDEO, "open");
    const item = downloadItem({ filename: "clip.final.exe", mime: "video/quicktime" });
    assert.equal(downloads.claim(item), true);
    assert.equal(path.basename(item.savePath), "clip.final.mov");
    assert.ok(item.savePath.startsWith(path.join(dir, "open") + path.sep));
    item.emit("done", {}, "completed");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(opened, [item.savePath]);
    downloads.start(webContents, VIDEO, "open");
    const stopped = downloadItem();
    downloads.claim(stopped);
    stopped.emit("done", {}, "cancelled");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(opened, [item.savePath]);
  } finally {
    done();
  }
});

test("Open in Default App refuses a file that is not a picture, video or audio", async () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents, opened, told } = mediaDownloads(dir);
    const url = `${CLOUD}/api/attachments/shot.png`;
    downloads.start(webContents, url, "open");
    const item = downloadItem({ url, filename: "shot.png", mime: "text/html" });
    assert.equal(downloads.claim(item), true);
    assert.equal(item.cancelled, true);
    assert.equal(item.savePath, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(opened, []);
    assert.equal(told[0].message, "This file can't be opened from here. Use Save As… instead.");
  } finally {
    done();
  }
});

test("a download started long ago, or from a URL the session cannot fetch, is not claimed", () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents, fetched, clock } = mediaDownloads(dir);
    assert.equal(downloads.start(webContents, "file:///etc/passwd", "open"), false);
    assert.deepEqual(fetched, []);
    downloads.start(webContents, VIDEO, "open");
    clock.now += 61_000;
    assert.equal(downloads.claim(downloadItem()), false);
  } finally {
    done();
  }
});

test("names stay inside the folder and away from Windows device names", () => {
  assert.equal(mediaCopyName("../../evil/clip.mp4", ".mp4"), "clip.mp4");
  assert.equal(mediaCopyName("CON", ".png"), "_CON.png");
  assert.equal(mediaCopyName("", ".webm"), "media.webm");
  assert.equal(mediaCopyName('a<b>:"c|?*.jpg', ".jpg"), "abc.jpg");
  assert.equal(savedName(downloadItem({ filename: "report.pdf", mime: "application/pdf" })), "report.pdf");
  assert.equal(savedName(downloadItem({ filename: "", mime: "image/png" })), "download.png");
});

test("opening and saving chat pictures use the original while Copy Image stays on the page", () => {
  for (const [original, suffix] of [
    [`${CLOUD}/api/attachments/shot.png`, "?side=288"],
    [`${CLOUD}/api/threads/t1/messages/m1/image`, "?side=768"],
    [`${CLOUD}/api/threads/t1/messages/m1/file?preview=1&ref=4`, "&side=288"],
  ]) {
    const { calls, menu } = harness();
    const items = menu({ mediaType: "image", hasImageContents: true, srcURL: original + suffix });
    click(items, "Copy Image");
    click(items, "Save Image As…");
    click(items, "Open in Default App");
    assert.deepEqual(calls, [["copyImageAt", 12, 34], ["download", original, "save"], ["download", original, "open"]]);
  }
});

test("unrelated side parameters stay intact", () => {
  for (const srcURL of [
    "https://other.example/api/attachments/shot.png?side=288",
    `${CLOUD}/other.png?side=288`,
    `${CLOUD}/api/threads/t1/messages/m1/file?media=abc&side=288`,
    `${CLOUD}/api/attachments/shot.png?side=left`,
  ]) {
    const { calls, menu } = harness();
    click(menu({ mediaType: "image", srcURL }), "Open in Default App");
    assert.deepEqual(calls, [["download", srcURL, "open"]]);
  }
});

test("Mac media clicks accept only exact message media grants", () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents, fetched } = mediaDownloads(dir);
    const route = VIDEO.slice(CLOUD.length);
    const image = "/api/threads/t/messages/m/file?preview=1&ref=0";
    for (const bad of [VIDEO, "//elsewhere" + route, route + "&path=/tmp/a", route + "#x", image + "&side=288", image.replace("0", "-1"), image.replace("/t/", "/../")]) {
      assert.equal(downloads.openMessage(webContents, CLOUD, bad, () => true), false);
    }
    assert.equal(downloads.openMessage(webContents, CLOUD, route, () => true), true);
    assert.equal(downloads.openMessage(webContents, CLOUD, image, () => true), false);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].split("&ombOpen=")[0], VIDEO);
  } finally { done(); }
});

test("only the initiating window can claim a media click and redirects are cancelled", () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents, fetched } = mediaDownloads(dir);
    downloads.openMessage(webContents, CLOUD, VIDEO.slice(CLOUD.length), () => true);
    assert.equal(downloads.claim(downloadItem(), {}), false);
    const foreign = downloadItem({ url: fetched[0] });
    assert.equal(downloads.claim(foreign, {}), true);
    assert.equal(foreign.cancelled, true);
    const item = downloadItem({ url: fetched[0] });
    item.getURLChain = () => [fetched[0], CLOUD + "/other"];
    assert.equal(downloads.claim(item, webContents), true);
    assert.equal(item.cancelled, true);
    assert.equal(item.savePath, null);
  } finally { done(); }
});

test("Save As preserves an exact link that already carries a media click tag", () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents } = mediaDownloads(dir);
    const url = VIDEO + "&ombOpen=12345678-1234-4123-8123-123456789abc";
    assert.equal(downloads.start(webContents, url, "save"), true);
    const item = downloadItem({ url });
    assert.equal(downloads.claim(item, webContents), true);
    assert.equal(item.cancelled, false);
    assert.ok(item.dialogOptions);
  } finally { done(); }
});

test("media clicks cannot overwrite pending saves or open after expiry", () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents, fetched, clock } = mediaDownloads(dir);
    const route = VIDEO.slice(CLOUD.length);
    downloads.start(webContents, VIDEO, "save");
    assert.equal(downloads.openMessage(webContents, CLOUD, route, () => true), false);
    const saved = downloadItem();
    downloads.claim(saved);
    assert.ok(saved.dialogOptions);
    assert.equal(downloads.openMessage(webContents, CLOUD, route, () => true), true);
    assert.equal(downloads.start(webContents, VIDEO, "save"), false);
    clock.now += 61000;
    const late = downloadItem({ url: fetched.at(-1) });
    assert.equal(downloads.claim(late, webContents), true);
    assert.equal(late.cancelled, true);
    assert.equal(late.savePath, null);
  } finally { done(); }
});

test("a swept message download cannot consume a new click for the same file", () => {
  const { dir, done } = scratch();
  try {
    const { downloads, webContents, fetched, clock } = mediaDownloads(dir);
    const click = () => downloads.openMessage(webContents, CLOUD, VIDEO.slice(CLOUD.length), () => true);
    assert.equal(click(), true);
    clock.now += 61000;
    assert.equal(click(), true);
    const late = downloadItem({ url: fetched[0] });
    assert.equal(downloads.claim(late, webContents), true);
    assert.equal(late.cancelled, true);
    assert.equal(late.savePath, null);
    const current = downloadItem({ url: fetched[1] });
    assert.equal(downloads.claim(current, webContents), true);
    assert.ok(current.savePath);
    assert.equal(downloads.claim(downloadItem(), webContents), false);
  } finally { done(); }
});

test("message clicks check the private copy and recheck consent after inspection", async () => {
  const { dir, done } = scratch();
  try {
    for (const result of ["text/html", "revoked", "video/mp4"]) {
      let allowed = true;
      const { downloads, webContents, fetched, opened } = mediaDownloads(dir, undefined, async (file) => {
        assert.equal(file, item.savePath);
        if (result === "revoked") allowed = false;
        return result === "text/html" ? result : "video/mp4";
      });
      assert.equal(downloads.openMessage(webContents, CLOUD, VIDEO.slice(CLOUD.length), () => allowed), true);
      const item = downloadItem({ url: fetched[0] });
      downloads.claim(item, webContents);
      await item.listeners("done")[0]({}, "completed");
      assert.deepEqual(opened, result === "video/mp4" ? [item.savePath] : []);
    }
  } finally { done(); }
});

test("a message click loses authority with its frame, workspace, focus or server", () => {
  let handle, check, server = {}, focused = true, local = true;
  const frame = { url: CLOUD + "/" };
  const sender = { mainFrame: frame, isFocused: () => focused };
  const event = { senderFrame: frame, sender };
  installMediaClicks({
    ipcMain: { handle: (_, fn) => { handle = fn; } }, guard: (_, fn) => fn, platform: "darwin",
    downloads: { openMessage: (_, origin, route, allowed) => { check = allowed; return origin === CLOUD && route === "test"; } },
    origin: () => CLOUD, current: () => server, local: () => local,
  });
  assert.equal(handle(event), true);
  assert.equal(handle(event, "test"), true);
  focused = false; assert.equal(check(), false);
  focused = true; local = false; assert.equal(check(), false);
  local = true; sender.mainFrame = { ...frame }; assert.equal(check(), false);
  sender.mainFrame = frame; assert.equal(check(), true);
  server = {}; assert.equal(check(), false);
  server = null; assert.equal(handle(event), false);
});

test("message downloads report interruptions but stay quiet on cancellation or lost consent", async () => {
  const { dir, done } = scratch();
  try {
    for (const [state, allowed, warnings] of [["interrupted", true, 1], ["cancelled", true, 0], ["interrupted", false, 0]]) {
      const { downloads, webContents, fetched, told, opened } = mediaDownloads(dir);
      let active = true;
      downloads.openMessage(webContents, CLOUD, VIDEO.slice(CLOUD.length), () => active);
      const item = downloadItem({ url: fetched[0] });
      downloads.claim(item, webContents);
      active = allowed;
      await item.listeners("done")[0]({}, state);
      assert.equal(told.length, warnings);
      assert.deepEqual(opened, []);
    }
  } finally { done(); }
});

test("message copies accept inspector aliases only for the matching container", async () => {
  const { dir, done } = scratch();
  try {
    for (const [mime, inspected, ok] of [
      ["audio/opus", "audio/ogg", true],
      ["audio/aac", "audio/x-hx-aac-adts", true],
      ["video/x-m4v", "video/mp4", true],
      ["audio/aac", "audio/ogg", false],
      ["video/x-m4v", "audio/x-hx-aac-adts", false],
      ["audio/opus", "text/html", false],
      ["video/mp4", undefined, false],
    ]) {
      const { downloads, webContents, fetched, opened, told } = mediaDownloads(dir, undefined, async () => inspected);
      downloads.openMessage(webContents, CLOUD, VIDEO.slice(CLOUD.length), () => true);
      const item = downloadItem({ url: fetched[0], mime });
      downloads.claim(item, webContents);
      await item.listeners("done")[0]({}, "completed");
      assert.deepEqual(opened, ok ? [item.savePath] : []);
      assert.equal(told.length, ok ? 0 : 1);
    }
  } finally { done(); }
});
